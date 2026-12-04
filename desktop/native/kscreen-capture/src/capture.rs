// Screen capture on Windows. Whole monitors use DXGI Desktop Duplication, which shows no
// capture border on Windows 10; windows (and monitors where duplication is refused) use
// Windows.Graphics.Capture. KSCREEN_CAPTURE_WGC=1 forces WGC for monitors too. Capture devices
// (cards, webcams) come from Media Foundation (device.rs).
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use windows::{
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1},
            Direct3D11::*,
            Dxgi::{
                Common::*, CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_NOT_FOUND,
                DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTPUT_DESC, IDXGIAdapter, IDXGIAdapter1,
                IDXGIDevice, IDXGIFactory1, IDXGIOutput, IDXGIOutput1, IDXGIOutputDuplication,
                IDXGISurface1,
            },
            Gdi::{
                BITMAP, DeleteObject, GetObjectW, HGDIOBJ, MONITOR_DEFAULTTONEAREST,
                MONITOR_DEFAULTTOPRIMARY, MonitorFromPoint, MonitorFromWindow,
            },
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::{
            CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, HICON,
            ICONINFO, IsIconic, IsWindow,
        },
    },
    core::{Interface, factory},
};

pub enum Source {
    Index(usize),
    Origin(i32, i32),
    Window(usize),
    // Media Foundation symbolic link, and the frame rate to pick the device's mode by.
    Device(String, u32),
}

// A captured picture: a WGC frame, or the helper's own copy of the duplicated desktop.
pub enum Frame {
    Wgc(Direct3D11CaptureFrame),
    Texture(ID3D11Texture2D),
}

impl Frame {
    fn texture(&self) -> Result<ID3D11Texture2D> {
        match self {
            Frame::Wgc(frame) => {
                let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                Ok(unsafe { access.GetInterface().context("textura BGRA do WGC")? })
            }
            Frame::Texture(texture) => Ok(texture.clone()),
        }
    }
}

pub struct Capture {
    backend: Backend,
    pub device: ID3D11Device,
    pub vendor_id: u32,
    window: Option<HWND>,
    size: (u32, u32),
}

enum Backend {
    Wgc(Wgc),
    Duplication(Box<Duplication>),
    Device(Box<crate::device::Device>),
}

fn create_device(adapter: &IDXGIAdapter1) -> Result<(ID3D11Device, u32)> {
    let adapter_desc = unsafe { adapter.GetDesc1()? };
    eprintln!(
        "Adaptador DXGI: {}",
        String::from_utf16_lossy(&adapter_desc.Description).trim_end_matches('\0')
    );
    let adapter: IDXGIAdapter = adapter.cast()?;
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
    }
    let device = device.unwrap();
    let multithread: ID3D11Multithread = device.cast()?;
    let _ = unsafe { multithread.SetMultithreadProtected(true) };
    Ok((device, adapter_desc.VendorId))
}

impl Capture {
    // A capture device has no monitor: it runs on the GPU with a hardware encoder (NVIDIA, then
    // AMD), or the first real adapter.
    fn device(link: &str, fps: u32) -> Result<Self> {
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
        let mut adapters = Vec::new();
        for index in 0.. {
            match unsafe { factory.EnumAdapters1(index) } {
                Ok(adapter) => adapters.push(adapter),
                Err(err) if err.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(err) => return Err(err.into()),
            }
        }
        let vendor = |a: &IDXGIAdapter1| unsafe { a.GetDesc1() }.map_or(0, |d| d.VendorId);
        let adapter = [0x10de, 0x1002]
            .iter()
            .find_map(|id| adapters.iter().find(|a| vendor(a) == *id))
            .or_else(|| adapters.iter().find(|a| vendor(a) != 0x1414))
            .context("nenhuma placa de vídeo")?;
        let (device, vendor_id) = create_device(adapter)?;
        let capture = crate::device::Device::open(link, &device, fps)?;
        Ok(Self {
            size: capture.size,
            backend: Backend::Device(Box::new(capture)),
            device,
            vendor_id,
            window: None,
        })
    }

    pub fn new(source: Source) -> Result<Self> {
        if let Source::Device(link, fps) = &source {
            return Self::device(link, *fps);
        }
        let dxgi_factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
        let primary = unsafe { MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY) };
        let mut monitors = Vec::new();
        for adapter_index in 0.. {
            let adapter = match unsafe { dxgi_factory.EnumAdapters1(adapter_index) } {
                Ok(adapter) => adapter,
                Err(err) if err.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(err) => return Err(err.into()),
            };
            for output_index in 0.. {
                let output = match unsafe { adapter.EnumOutputs(output_index) } {
                    Ok(output) => output,
                    Err(err) if err.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(err) => return Err(err.into()),
                };
                let desc = unsafe { output.GetDesc()? };
                if desc.AttachedToDesktop.as_bool() {
                    monitors.push((adapter.clone(), output, desc));
                }
            }
        }
        monitors.sort_by_key(|(_, _, desc)| desc.Monitor != primary);
        let window = match source {
            Source::Window(handle) => {
                let hwnd = HWND(handle as *mut _);
                ensure!(unsafe { IsWindow(Some(hwnd)) }.as_bool(), "janela inválida");
                Some(hwnd)
            }
            _ => None,
        };
        let selected = match source {
            Source::Index(index) => monitors.get(index),
            Source::Origin(x, y) => monitors.iter().find(|(_, _, d)| {
                d.DesktopCoordinates.left == x && d.DesktopCoordinates.top == y
            }),
            Source::Window(_) => {
                let target =
                    unsafe { MonitorFromWindow(window.unwrap(), MONITOR_DEFAULTTONEAREST) };
                monitors.iter().find(|(_, _, d)| d.Monitor == target)
            }
            Source::Device(..) => unreachable!(),
        };
        let Some((adapter, output, desc)) = selected else {
            bail!("monitor não encontrado no DXGI")
        };
        let (device, vendor_id) = create_device(adapter)?;

        if window.is_none() && std::env::var_os("KSCREEN_CAPTURE_WGC").is_none() {
            match Duplication::new(&device, output, desc) {
                Ok(duplication) => {
                    eprintln!("Captura: Desktop Duplication");
                    return Ok(Self {
                        size: duplication.size,
                        backend: Backend::Duplication(Box::new(duplication)),
                        device,
                        vendor_id,
                        window,
                    });
                }
                Err(err) => eprintln!("Desktop Duplication indisponível, usando WGC: {err:#}"),
            }
        }
        let wgc = Wgc::new(&device, window, desc)?;
        eprintln!("Captura: WGC");
        Ok(Self {
            size: wgc.size,
            backend: Backend::Wgc(wgc),
            device,
            vendor_id,
            window,
        })
    }

    pub fn name(&self) -> &'static str {
        match self.backend {
            Backend::Wgc(_) => "WGC",
            Backend::Duplication(_) => "Desktop Duplication",
            Backend::Device(_) => "Dispositivo",
        }
    }

    pub fn is_window(&self) -> bool {
        self.window.is_some()
    }

    pub fn paused(&self) -> Result<bool> {
        let Backend::Wgc(wgc) = &self.backend else {
            return Ok(false);
        };
        ensure!(
            !wgc.closed.load(Ordering::Relaxed),
            "fonte de captura encerrada"
        );
        let Some(window) = self.window else {
            return Ok(false);
        };
        ensure!(
            unsafe { IsWindow(Some(window)) }.as_bool(),
            "janela encerrada"
        );
        Ok(unsafe { IsIconic(window) }.as_bool())
    }

    pub fn reset_pool(&mut self) -> Result<()> {
        match &mut self.backend {
            Backend::Wgc(wgc) => wgc.reset_pool(),
            // Duplication hands out its last picture again: nothing is pending.
            Backend::Duplication(duplication) => {
                duplication.last_cursor = None;
                Ok(())
            }
            Backend::Device(_) => Ok(()),
        }
    }

    pub fn latest(&mut self, current: &mut Option<Frame>) -> Result<()> {
        match &mut self.backend {
            Backend::Wgc(wgc) => wgc.latest(current)?,
            Backend::Duplication(duplication) => duplication.latest(&self.device, current)?,
            Backend::Device(device) => {
                if let Some(texture) = device.latest()? {
                    *current = Some(Frame::Texture(texture));
                }
            }
        }
        self.size = match &self.backend {
            Backend::Wgc(wgc) => wgc.size,
            Backend::Duplication(duplication) => duplication.size,
            Backend::Device(device) => device.size,
        };
        Ok(())
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }
}

// ---------------------------------------------------------------------------------------------
// Windows.Graphics.Capture

struct Wgc {
    item: GraphicsCaptureItem,
    closed_token: i64,
    closed: Arc<AtomicBool>,
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    winrt_device: IDirect3DDevice,
    size: (u32, u32),
}

impl Wgc {
    fn new(device: &ID3D11Device, window: Option<HWND>, desc: &DXGI_OUTPUT_DESC) -> Result<Self> {
        ensure!(
            GraphicsCaptureSession::IsSupported()?,
            "WGC indisponível nesta sessão"
        );
        let dxgi: IDXGIDevice = device.cast()?;
        let winrt_device = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = unsafe {
            match window {
                Some(hwnd) => interop.CreateForWindow(hwnd)?,
                None => interop.CreateForMonitor(desc.Monitor)?,
            }
        };
        let closed = Arc::new(AtomicBool::new(false));
        let closed_flag = closed.clone();
        let closed_token = item.Closed(&TypedEventHandler::new(move |_, _| {
            closed_flag.store(true, Ordering::Relaxed);
            Ok(())
        }))?;
        let size = item.Size()?;
        ensure!(
            size.Width > 0 && size.Height > 0,
            "fonte sem área de captura"
        );
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            size,
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        let _ = session.SetIsCursorCaptureEnabled(true);
        // Windows controls whether the session is allowed to remove the indicator.
        let _ = session.SetIsBorderRequired(false);
        session.StartCapture()?;
        Ok(Self {
            item,
            closed_token,
            closed,
            session,
            pool,
            winrt_device,
            size: (size.Width as u32, size.Height as u32),
        })
    }

    fn reset_pool(&self) -> Result<()> {
        self.pool.Recreate(
            &self.winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            windows::Graphics::SizeInt32 {
                Width: self.size.0 as i32,
                Height: self.size.1 as i32,
            },
        )?;
        Ok(())
    }

    fn latest(&mut self, current: &mut Option<Frame>) -> Result<()> {
        for _ in 0..3 {
            match self.pool.TryGetNextFrame() {
                Ok(frame) => {
                    let size = frame.ContentSize()?;
                    if size.Width <= 0 || size.Height <= 0 {
                        continue;
                    }
                    let dimensions = (size.Width as u32, size.Height as u32);
                    if dimensions != self.size {
                        drop(frame);
                        *current = None;
                        self.pool.Recreate(
                            &self.winrt_device,
                            DirectXPixelFormat::B8G8R8A8UIntNormalized,
                            3,
                            size,
                        )?;
                        self.size = dimensions;
                        break;
                    }
                    *current = Some(Frame::Wgc(frame));
                }
                // The frame pool returns S_OK with a null interface when empty.
                Err(err) if err.code().is_ok() => break,
                Err(err) => return Err(err.into()),
            }
        }
        Ok(())
    }
}

impl Drop for Wgc {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.closed_token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

// ---------------------------------------------------------------------------------------------
// DXGI Desktop Duplication

// How long the desktop may stay out of reach (UAC, a mode change) before the capture fails.
const ACCESS_GRACE: Duration = Duration::from_secs(15);

struct Duplication {
    output: IDXGIOutput1,
    context: ID3D11DeviceContext,
    duplication: Option<IDXGIOutputDuplication>,
    lost_since: Option<Instant>,
    origin: (i32, i32),
    size: (u32, u32),
    // The desktop as duplicated, and the picture handed out (desktop + cursor).
    desktop: Option<ID3D11Texture2D>,
    frame: Option<ID3D11Texture2D>,
    // Small GDI-compatible texture where the cursor is drawn over the desktop under it.
    patch: Option<(ID3D11Texture2D, (u32, u32))>,
    shape: Option<CursorShape>,
    last_cursor: Option<(isize, i32, i32)>,
}

#[derive(Clone, Copy)]
struct CursorShape {
    handle: isize,
    hotspot: (i32, i32),
    size: (u32, u32),
}

impl Duplication {
    fn new(device: &ID3D11Device, output: &IDXGIOutput, desc: &DXGI_OUTPUT_DESC) -> Result<Self> {
        // The duplicated image is not rotated; WGC handles rotated monitors.
        ensure!(
            desc.Rotation == DXGI_MODE_ROTATION_IDENTITY
                || desc.Rotation == DXGI_MODE_ROTATION_UNSPECIFIED,
            "monitor girado"
        );
        let output: IDXGIOutput1 = output.cast()?;
        let duplication = unsafe { output.DuplicateOutput(device) }.context("DuplicateOutput")?;
        let rect = desc.DesktopCoordinates;
        Ok(Self {
            output,
            context: unsafe { device.GetImmediateContext()? },
            duplication: Some(duplication),
            lost_since: None,
            origin: (rect.left, rect.top),
            size: (
                (rect.right - rect.left) as u32,
                (rect.bottom - rect.top) as u32,
            ),
            desktop: None,
            frame: None,
            patch: None,
            shape: None,
            last_cursor: None,
        })
    }

    fn reopen(&mut self, device: &ID3D11Device) -> Result<bool> {
        match unsafe { self.output.DuplicateOutput(device) } {
            Ok(duplication) => {
                let desc = unsafe { self.output.GetDesc()? };
                ensure!(
                    desc.Rotation == DXGI_MODE_ROTATION_IDENTITY
                        || desc.Rotation == DXGI_MODE_ROTATION_UNSPECIFIED,
                    "o monitor foi girado durante a captura"
                );
                self.origin = (desc.DesktopCoordinates.left, desc.DesktopCoordinates.top);
                self.duplication = Some(duplication);
                self.lost_since = None;
                self.last_cursor = None;
                Ok(true)
            }
            Err(err) => {
                let since = *self.lost_since.get_or_insert_with(Instant::now);
                if since.elapsed() > ACCESS_GRACE {
                    bail!("Desktop Duplication perdida: {err}");
                }
                Ok(false)
            }
        }
    }

    fn latest(&mut self, device: &ID3D11Device, current: &mut Option<Frame>) -> Result<()> {
        if self.duplication.is_none() && !self.reopen(device)? {
            return Ok(());
        }
        let duplication = self.duplication.clone().unwrap();
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let mut changed = false;
        match unsafe { duplication.AcquireNextFrame(0, &mut info, &mut resource) } {
            Ok(()) => {
                let copied = (|| -> Result<bool> {
                    if info.LastPresentTime == 0 {
                        return Ok(false); // pointer-only update
                    }
                    let source: ID3D11Texture2D =
                        resource.context("quadro sem textura")?.cast()?;
                    self.ensure_textures(device, &source)?;
                    unsafe { self.context.CopyResource(self.desktop.as_ref().unwrap(), &source) };
                    Ok(true)
                })();
                let _ = unsafe { duplication.ReleaseFrame() };
                changed = copied?;
            }
            Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => {}
            Err(err) if err.code() == DXGI_ERROR_ACCESS_LOST => {
                // UAC, the lock screen or a mode change: keep the last picture until it returns.
                eprintln!("Desktop Duplication perdeu o acesso; reabrindo");
                self.duplication = None;
                self.lost_since = Some(Instant::now());
                return Ok(());
            }
            Err(err) => return Err(err).context("AcquireNextFrame"),
        }
        let Some(desktop) = self.desktop.clone() else {
            return Ok(());
        };
        let cursor = self.cursor();
        let key = cursor.map(|(shape, x, y)| (shape.handle, x, y));
        if !changed && key == self.last_cursor && current.is_some() {
            return Ok(());
        }
        self.last_cursor = key;
        let frame = self.frame.clone().unwrap();
        unsafe { self.context.CopyResource(&frame, &desktop) };
        if let Some((shape, x, y)) = cursor
            && let Err(err) = self.draw_cursor(device, &frame, shape, x, y)
        {
            eprintln!("Cursor não desenhado: {err:#}");
        }
        *current = Some(Frame::Texture(frame));
        Ok(())
    }

    fn ensure_textures(&mut self, device: &ID3D11Device, source: &ID3D11Texture2D) -> Result<()> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { source.GetDesc(&mut desc) };
        let size = (desc.Width, desc.Height);
        if self.desktop.is_some() && size == self.size {
            return Ok(());
        }
        ensure!(
            desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM,
            "formato de área de trabalho inesperado ({:?})",
            desc.Format
        );
        let desc = D3D11_TEXTURE2D_DESC {
            Width: desc.Width,
            Height: desc.Height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            ..Default::default()
        };
        let create = || -> Result<ID3D11Texture2D> {
            let mut texture = None;
            unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture))? };
            Ok(texture.unwrap())
        };
        self.desktop = Some(create().context("textura da área de trabalho")?);
        self.frame = Some(create().context("textura do quadro")?);
        self.size = size;
        Ok(())
    }

    // The visible cursor on this monitor: its shape and top-left corner in output pixels.
    fn cursor(&mut self) -> Option<(CursorShape, i32, i32)> {
        let mut info = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        unsafe { GetCursorInfo(&mut info) }.ok()?;
        if info.flags.0 & CURSOR_SHOWING.0 == 0 || info.hCursor.is_invalid() {
            return None;
        }
        let handle = info.hCursor.0 as isize;
        let shape = match self.shape {
            Some(shape) if shape.handle == handle => shape,
            _ => {
                let shape = cursor_shape(HICON(info.hCursor.0), handle)?;
                self.shape = Some(shape);
                shape
            }
        };
        let x = info.ptScreenPos.x - self.origin.0 - shape.hotspot.0;
        let y = info.ptScreenPos.y - self.origin.1 - shape.hotspot.1;
        let (w, h) = (shape.size.0 as i32, shape.size.1 as i32);
        let (width, height) = (self.size.0 as i32, self.size.1 as i32);
        if x + w <= 0 || y + h <= 0 || x >= width || y >= height {
            return None;
        }
        Some((shape, x, y))
    }

    fn draw_cursor(
        &mut self,
        device: &ID3D11Device,
        frame: &ID3D11Texture2D,
        shape: CursorShape,
        x: i32,
        y: i32,
    ) -> Result<()> {
        let (w, h) = shape.size;
        if self.patch.as_ref().is_none_or(|(_, size)| *size != (w, h)) {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                MiscFlags: D3D11_RESOURCE_MISC_GDI_COMPATIBLE.0 as u32,
                ..Default::default()
            };
            let mut texture = None;
            unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture))? };
            self.patch = Some((texture.unwrap(), (w, h)));
        }
        let patch = &self.patch.as_ref().unwrap().0;
        // The part of the cursor inside the monitor, in frame and in patch coordinates.
        let left = x.max(0);
        let top = y.max(0);
        let right = (x + w as i32).min(self.size.0 as i32);
        let bottom = (y + h as i32).min(self.size.1 as i32);
        let region = D3D11_BOX {
            left: left as u32,
            top: top as u32,
            front: 0,
            right: right as u32,
            bottom: bottom as u32,
            back: 1,
        };
        let inside = D3D11_BOX {
            left: (left - x) as u32,
            top: (top - y) as u32,
            front: 0,
            right: (right - x) as u32,
            bottom: (bottom - y) as u32,
            back: 1,
        };
        unsafe {
            self.context.CopySubresourceRegion(
                patch,
                0,
                inside.left,
                inside.top,
                0,
                frame,
                0,
                Some(&region),
            );
            // GDI draws every cursor kind, including the inverting (XOR) ones.
            let surface: IDXGISurface1 = patch.cast()?;
            let dc = surface.GetDC(false)?;
            let drawn = DrawIconEx(dc, 0, 0, HICON(shape.handle as *mut _), 0, 0, 0, None, DI_NORMAL);
            surface.ReleaseDC(None)?;
            drawn?;
            self.context.CopySubresourceRegion(
                frame,
                0,
                region.left,
                region.top,
                0,
                patch,
                0,
                Some(&inside),
            );
        }
        Ok(())
    }
}

fn cursor_shape(icon: HICON, handle: isize) -> Option<CursorShape> {
    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(icon, &mut info) }.ok()?;
    let bitmap_size = |bitmap: HGDIOBJ| -> Option<(u32, u32)> {
        if bitmap.is_invalid() {
            return None;
        }
        let mut bits = BITMAP::default();
        let read = unsafe {
            GetObjectW(
                bitmap,
                size_of::<BITMAP>() as i32,
                Some((&mut bits as *mut BITMAP).cast()),
            )
        };
        (read != 0).then_some((bits.bmWidth as u32, bits.bmHeight as u32))
    };
    let color = bitmap_size(info.hbmColor.into());
    let mask = bitmap_size(info.hbmMask.into());
    unsafe {
        if !info.hbmColor.is_invalid() {
            let _ = DeleteObject(info.hbmColor.into());
        }
        if !info.hbmMask.is_invalid() {
            let _ = DeleteObject(info.hbmMask.into());
        }
    }
    // A monochrome cursor stacks its AND and XOR masks in one bitmap of double height.
    let size = color.or(mask.map(|(w, h)| (w, h / 2)))?;
    (size.0 > 0 && size.1 > 0).then_some(CursorShape {
        handle,
        hotspot: (info.xHotspot as i32, info.yHotspot as i32),
        size,
    })
}

fn fit_rect((iw, ih): (u32, u32), (ow, oh): (u32, u32)) -> RECT {
    // NV12 output and offsets are even to keep the chroma plane aligned.
    let width = (ow.min(oh * iw / ih) & !1).max(2);
    let height = (oh.min(ow * ih / iw) & !1).max(2);
    let left = ((ow - width) / 2 & !1) as i32;
    let top = ((oh - height) / 2 & !1) as i32;
    RECT {
        left,
        top,
        right: left + width as i32,
        bottom: top + height as i32,
    }
}

pub struct Converter {
    device: ID3D11Device,
    video: ID3D11VideoDevice,
    context: ID3D11VideoContext,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    width: u32,
    height: u32,
}

impl Converter {
    pub fn new(
        device: &ID3D11Device,
        input: (u32, u32),
        output: (u32, u32),
        fps: u32,
    ) -> Result<Self> {
        let video: ID3D11VideoDevice = device.cast()?;
        let context: ID3D11VideoContext = unsafe { device.GetImmediateContext()? }.cast()?;
        let (width, height) = output;
        let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputWidth: input.0,
            InputHeight: input.1,
            InputFrameRate: DXGI_RATIONAL {
                Numerator: fps,
                Denominator: 1,
            },
            OutputWidth: width,
            OutputHeight: height,
            OutputFrameRate: DXGI_RATIONAL {
                Numerator: fps,
                Denominator: 1,
            },
            Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
        };
        unsafe {
            let enumerator = video.CreateVideoProcessorEnumerator(&desc)?;
            let processor = video.CreateVideoProcessor(&enumerator, 0)?;
            let source = RECT {
                right: input.0 as i32,
                bottom: input.1 as i32,
                ..Default::default()
            };
            let dest = fit_rect(input, output);
            let target = RECT {
                right: width as i32,
                bottom: height as i32,
                ..Default::default()
            };
            let black = D3D11_VIDEO_COLOR {
                Anonymous: D3D11_VIDEO_COLOR_0 {
                    RGBA: D3D11_VIDEO_COLOR_RGBA {
                        R: 0.0,
                        G: 0.0,
                        B: 0.0,
                        A: 1.0,
                    },
                },
            };
            context.VideoProcessorSetOutputBackgroundColor(&processor, false, &black);
            context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&source));
            context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&dest));
            context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&target));
            context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            if let Ok(context1) = context.cast::<ID3D11VideoContext1>() {
                context1.VideoProcessorSetStreamColorSpace1(
                    &processor,
                    0,
                    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                );
                context1.VideoProcessorSetOutputColorSpace1(
                    &processor,
                    DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
                );
            }
            Ok(Self {
                device: device.clone(),
                video,
                context,
                enumerator,
                processor,
                width,
                height,
            })
        }
    }

    pub fn nv12(
        &self,
        frame: &Frame,
        reuse: Option<&ID3D11Texture2D>,
    ) -> Result<ID3D11Texture2D> {
        let source = frame.texture()?;
        let desc = D3D11_TEXTURE2D_DESC {
            Width: self.width,
            Height: self.height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            ..Default::default()
        };
        unsafe {
            let texture = if let Some(texture) = reuse {
                texture.clone()
            } else {
                // AMF may retain the surface after submit. NVENC can reuse the texture
                // because its synchronous output path has already unmapped it.
                let mut texture = None;
                self.device
                    .CreateTexture2D(&desc, None, Some(&mut texture))
                    .context("textura de saída NV12")?;
                texture.unwrap()
            };
            let mut input = None;
            let mut output = None;
            self.video
                .CreateVideoProcessorInputView(
                    &source,
                    &self.enumerator,
                    &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                        ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                        ..Default::default()
                    },
                    Some(&mut input),
                )
                .context("view de entrada do VideoProcessor")?;
            self.video
                .CreateVideoProcessorOutputView(
                    &texture,
                    &self.enumerator,
                    &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                        ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                        ..Default::default()
                    },
                    Some(&mut output),
                )
                .context("view de saída do VideoProcessor")?;
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: std::mem::ManuallyDrop::new(input),
                ..Default::default()
            };
            let result = self.context.VideoProcessorBlt(
                &self.processor,
                &output.unwrap(),
                0,
                std::slice::from_ref(&stream),
            );
            std::mem::ManuallyDrop::drop(&mut stream.pInputSurface);
            result.context("VideoProcessorBlt")?;
            Ok(texture)
        }
    }
}
