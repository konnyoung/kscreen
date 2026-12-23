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
            Direct3D::{
                D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
                D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST,
                Fxc::{D3DCOMPILE_OPTIMIZATION_LEVEL3, D3DCompile},
                ID3DBlob,
            },
            Direct3D11::*,
            Dxgi::{
                Common::*, CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_NOT_FOUND,
                DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTPUT_DESC, IDXGIAdapter, IDXGIAdapter1,
                IDXGIDevice, IDXGIFactory1, IDXGIOutput, IDXGIOutput1, IDXGIOutputDuplication,
            },
            Gdi::{
                BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection,
                DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetObjectW, HGDIOBJ, HMONITOR,
                MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, MonitorFromPoint,
                MonitorFromWindow, SelectObject,
            },
        },
        System::{
            Threading::{
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW,
            },
            WinRT::{
                Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
                Graphics::Capture::IGraphicsCaptureItemInterop,
            },
        },
        UI::WindowsAndMessaging::{
            CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetClassNameW, GetCursorInfo,
            GetForegroundWindow, GetIconInfo, GetShellWindow, GetWindowRect,
            GetWindowThreadProcessId, HICON, ICONINFO, IsIconic, IsWindow,
        },
    },
    core::{Interface, Owned, PCSTR, PWSTR, factory, s},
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
    // The copy of the screen and the NV12 conversion run on the 3D engine. With a game past ~85%
    // of it (Fortnite uncapped), that work got no turn for up to 30 s even with the process at
    // HIGH/REALTIME, and the encoder starved behind it. The device's own priority orders its work
    // against the other processes' in the GPU queue.
    let dxgi: IDXGIDevice = device.cast()?;
    match unsafe { dxgi.SetGPUThreadPriority(7) } {
        Ok(()) => eprintln!("Prioridade do dispositivo na GPU: 7"),
        Err(err) => eprintln!("Prioridade do dispositivo na GPU recusada: {err}"),
    }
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

    pub fn new(source: Source, fps: u32) -> Result<Self> {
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
                    monitors.push((adapter.clone(), output, desc, output_index as usize));
                }
            }
        }
        monitors.sort_by_key(|(_, _, desc, _)| desc.Monitor != primary);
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
            Source::Origin(x, y) => monitors.iter().find(|(_, _, d, _)| {
                d.DesktopCoordinates.left == x && d.DesktopCoordinates.top == y
            }),
            Source::Window(_) => {
                let target =
                    unsafe { MonitorFromWindow(window.unwrap(), MONITOR_DEFAULTTONEAREST) };
                monitors.iter().find(|(_, _, d, _)| d.Monitor == target)
            }
            Source::Device(..) => unreachable!(),
        };
        let Some((adapter, output, desc, output_index)) = selected else {
            bail!("monitor não encontrado no DXGI")
        };
        let (device, vendor_id) = create_device(adapter)?;

        if window.is_none() && std::env::var_os("KSCREEN_CAPTURE_WGC").is_none() {
            // AMD: the driver's own capture, which a game holding the GPU doesn't delay.
            let display = (vendor_id == 0x1002
                && std::env::var_os("KSCREEN_CAPTURE_DD").is_none())
            .then(|| {
                // One capture per monitor: when the source changes, the previous helper is
                // still closing it for a moment.
                let start = Instant::now();
                loop {
                    let result = crate::amf::DisplayCapture::new(&device, *output_index, fps.clamp(30, 120));
                    if result.is_ok() || start.elapsed() > Duration::from_secs(3) {
                        break result;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            })
            .and_then(|result| {
                result
                    .inspect_err(|err| eprintln!("Captura AMD indisponível: {err:#}"))
                    .ok()
            });
            match Duplication::new(&device, output, desc, display) {
                Ok(duplication) => {
                    eprintln!(
                        "Captura: {}",
                        if duplication.display.is_some() { "AMD" } else { "Desktop Duplication" }
                    );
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
        let wgc = Wgc::new(&device, window, desc.Monitor)?;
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
        match &self.backend {
            Backend::Wgc(_) => "WGC",
            Backend::Duplication(duplication) if duplication.display.is_some() => "Captura AMD",
            Backend::Duplication(_) => "Desktop Duplication",
            Backend::Device(_) => "Dispositivo",
        }
    }

    pub fn is_window(&self) -> bool {
        self.window.is_some()
    }

    pub fn is_device(&self) -> bool {
        matches!(self.backend, Backend::Device(_))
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

    // A true result asks the existing encoders for a keyframe after a fallback.
    pub fn latest(&mut self, current: &mut Option<Frame>) -> Result<bool> {
        let mut switched = false;
        let replacement = match &mut self.backend {
            Backend::Wgc(wgc) => {
                wgc.latest(current)?;
                None
            }
            Backend::Duplication(duplication) => {
                let had_amd_display = duplication.display.is_some();
                let result = duplication.latest(&self.device, current);
                if result.is_err() {
                    duplication.lost_since.get_or_insert_with(Instant::now);
                }
                switched = had_amd_display && duplication.display.is_none();
                if result.is_ok() && duplication.using_amd_display {
                    duplication.wgc_fallback = WgcFallback::Untried;
                    None
                } else {
                    duplication.recover_with_wgc(&self.device, current, result)?
                }
            }
            Backend::Device(device) => {
                if let Some(texture) = device.latest()? {
                    *current = Some(Frame::Texture(texture));
                }
                None
            }
        };
        if let Some(wgc) = replacement {
            self.backend = Backend::Wgc(wgc);
            switched = true;
        }
        self.size = match &self.backend {
            Backend::Wgc(wgc) => wgc.size,
            Backend::Duplication(duplication) => duplication.size,
            Backend::Device(device) => device.size,
        };
        Ok(switched)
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
    fn new(device: &ID3D11Device, window: Option<HWND>, monitor: HMONITOR) -> Result<Self> {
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
                None => interop.CreateForMonitor(monitor)?,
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
const FALLBACK_GRACE: Duration = Duration::from_secs(1);
const WGC_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(2);
const AMD_NO_FRAME_TIMEOUT: Duration = Duration::from_secs(2);

enum WgcFallback {
    Untried,
    Waiting(Wgc, Instant),
    Unavailable,
}

struct Duplication {
    // AMD's driver capture; Desktop Duplication when absent or when it fails.
    display: Option<crate::amf::DisplayCapture>,
    using_amd_display: bool,
    amd_behind_since: Option<Instant>,
    monitor: HMONITOR,
    wgc_fallback: WgcFallback,
    // Cache the foreground executable classification so the capture loop doesn't open a process
    // handle on every frame. Match both the window handle and PID.
    fullscreen_app: Option<(HWND, u32, bool)>,
    output: IDXGIOutput1,
    context: ID3D11DeviceContext,
    duplication: Option<IDXGIOutputDuplication>,
    lost_since: Option<Instant>,
    origin: (i32, i32),
    size: (u32, u32),
    // The desktop as duplicated, and the picture handed out (desktop + cursor).
    desktop: Option<ID3D11Texture2D>,
    frame: Option<ID3D11Texture2D>,
    // Draws the cursor over the frame; made with the first cursor.
    painter: Option<CursorPainter>,
    shape: Option<CursorShape>,
    last_cursor: Option<(isize, i32, i32)>,
}

fn process_image_name(pid: u32) -> Option<String> {
    let process = unsafe {
        Owned::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?)
    };
    let mut path = [0u16; 32_768];
    let mut len = path.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            *process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut len,
        )
    }
    .ok()?;
    Some(String::from_utf16_lossy(&path[..len as usize]))
}

fn prefers_desktop_duplication(image: &str) -> bool {
    let executable = image.rsplit('\\').next().unwrap_or(image);
    matches!(
        executable.to_ascii_lowercase().as_str(),
        "chrome.exe" | "msedge.exe" | "firefox.exe" | "brave.exe" | "opera.exe"
            | "vivaldi.exe" | "chromium.exe" | "librewolf.exe" | "waterfox.exe" | "zen.exe"
            | "vlc.exe" | "mpv.exe" | "mpc-hc.exe" | "mpc-hc64.exe" | "mpc-be.exe"
            | "mpc-be64.exe" | "wmplayer.exe" | "microsoft.media.player.exe"
    )
}

#[derive(Clone, Copy)]
struct CursorShape {
    handle: isize,
    hotspot: (i32, i32),
    size: (u32, u32),
}

impl Duplication {
    fn new(
        device: &ID3D11Device,
        output: &IDXGIOutput,
        desc: &DXGI_OUTPUT_DESC,
        display: Option<crate::amf::DisplayCapture>,
    ) -> Result<Self> {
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
            display,
            output,
            context: unsafe { device.GetImmediateContext()? },
            duplication: Some(duplication),
            using_amd_display: false,
            amd_behind_since: None,
            monitor: desc.Monitor,
            wgc_fallback: WgcFallback::Untried,
            fullscreen_app: None,
            lost_since: None,
            origin: (rect.left, rect.top),
            size: (
                (rect.right - rect.left) as u32,
                (rect.bottom - rect.top) as u32,
            ),
            desktop: None,
            frame: None,
            painter: None,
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
                ensure!(
                    desc.AttachedToDesktop.as_bool() && desc.Monitor == self.monitor,
                    "monitor selecionado indisponível"
                );
                self.origin = (desc.DesktopCoordinates.left, desc.DesktopCoordinates.top);
                self.duplication = Some(duplication);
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
        // Desktop Duplication hands out a copy the DWM makes from the game's frame, seconds late
        // when a game holds the GPU; the AMD capture keeps up there but tears on the desktop.
        if self.display.is_some() {
            let use_amd_display = self.amd_fullscreen_in_front();
            if use_amd_display != self.using_amd_display {
                self.using_amd_display = use_amd_display;
                self.amd_behind_since = None;
                eprintln!(
                    "{}",
                    if use_amd_display {
                        "Tela cheia na frente: captura AMD"
                    } else {
                        "Voltando para Desktop Duplication"
                    }
                );
            }
            if use_amd_display && self.latest_display(device, current)? {
                return Ok(());
            }
        }
        if self.duplication.is_none() && !self.reopen(device)? {
            return Ok(());
        }
        let duplication = self.duplication.clone().unwrap();
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let mut changed = false;
        crate::diag::stage(crate::diag::Stage::Acquire);
        match unsafe { duplication.AcquireNextFrame(0, &mut info, &mut resource) } {
            Ok(()) => {
                let copied = (|| -> Result<bool> {
                    if info.LastPresentTime == 0 {
                        return Ok(false); // pointer-only update
                    }
                    let source: ID3D11Texture2D =
                        resource.context("quadro sem textura")?.cast()?;
                    self.ensure_textures(device, &source)?;
                    crate::diag::stage(crate::diag::Stage::CopyDesktop);
                    unsafe { self.context.CopyResource(self.desktop.as_ref().unwrap(), &source) };
                    Ok(true)
                })();
                crate::diag::stage(crate::diag::Stage::Release);
                let _ = unsafe { duplication.ReleaseFrame() };
                changed = copied?;
                if changed {
                    self.lost_since = None;
                    crate::diag::new_frame();
                }
            }
            Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => {}
            Err(err) if err.code() == DXGI_ERROR_ACCESS_LOST => {
                // UAC, the lock screen or a mode change: keep the last picture until it returns.
                eprintln!("Desktop Duplication perdeu o acesso; reabrindo");
                self.duplication = None;
                self.lost_since.get_or_insert_with(Instant::now);
                return Ok(());
            }
            Err(err) => return Err(err).context("AcquireNextFrame"),
        }
        self.compose(device, changed, current)
    }

    fn recover_with_wgc(
        &mut self,
        device: &ID3D11Device,
        current: &mut Option<Frame>,
        duplication_result: Result<()>,
    ) -> Result<Option<Wgc>> {
        if duplication_result.is_ok()
            && self.lost_since.is_none_or(|since| {
                since.elapsed() < FALLBACK_GRACE
                    && matches!(self.wgc_fallback, WgcFallback::Untried)
            })
        {
            self.wgc_fallback = WgcFallback::Untried;
            return Ok(None);
        }

        // Keep the last frame and keep reopening DXGI while WGC starts. Commit the switch
        // only after WGC yields a frame from the originally selected monitor.
        if matches!(self.wgc_fallback, WgcFallback::Untried) {
            let candidate = (|| -> Result<Wgc> {
                let desc = unsafe { self.output.GetDesc()? };
                ensure!(
                    desc.AttachedToDesktop.as_bool() && desc.Monitor == self.monitor,
                    "monitor selecionado indisponível"
                );
                Wgc::new(device, None, self.monitor)
            })();
            self.wgc_fallback = match candidate {
                Ok(wgc) => WgcFallback::Waiting(wgc, Instant::now()),
                Err(err) => {
                    eprintln!("Fallback para WGC indisponível: {err:#}");
                    WgcFallback::Unavailable
                }
            };
        }

        if let WgcFallback::Waiting(wgc, started) = &mut self.wgc_fallback {
            let mut first = None;
            let result = wgc.latest(&mut first);
            if result.is_ok() && first.is_some() && !wgc.closed.load(Ordering::Relaxed) {
                let WgcFallback::Waiting(wgc, _) =
                    std::mem::replace(&mut self.wgc_fallback, WgcFallback::Unavailable)
                else {
                    unreachable!()
                };
                *current = first;
                self.disable_amd_display();
                eprintln!("Captura recuperada com WGC no mesmo monitor");
                return Ok(Some(wgc));
            }
            if let Err(err) = result {
                eprintln!("Fallback para WGC falhou: {err:#}");
            } else if !wgc.closed.load(Ordering::Relaxed)
                && started.elapsed() < WGC_FIRST_FRAME_TIMEOUT
            {
                return Ok(None);
            } else {
                eprintln!("Fallback para WGC não entregou nenhum quadro");
            }
            self.wgc_fallback = WgcFallback::Unavailable;
        }
        duplication_result?;
        ensure!(
            self.lost_since.is_none_or(|since| since.elapsed() < ACCESS_GRACE),
            "Desktop Duplication não voltou a entregar quadros"
        );
        Ok(None)
    }

    fn disable_amd_display(&mut self) {
        if let Some(mut display) = self.display.take() {
            display.retire();
        }
        self.using_amd_display = false;
    }

    // False lets the same capture tick continue via Desktop Duplication.
    fn latest_display(&mut self, device: &ID3D11Device, current: &mut Option<Frame>) -> Result<bool> {
        // Keep the duplication drained so it is current when the game leaves. An advancing
        // DXGI desktop while AMD has no picture distinguishes a stalled backend from an idle screen.
        let mut desktop_changed = false;
        if let Some(duplication) = &self.duplication {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            if unsafe { duplication.AcquireNextFrame(0, &mut info, &mut resource) }.is_ok() {
                let _ = unsafe { duplication.ReleaseFrame() };
                desktop_changed = info.LastPresentTime != 0;
            }
        }
        crate::diag::stage(crate::diag::Stage::Acquire);
        let captured = self.display.as_mut().unwrap().latest().and_then(|texture| {
            let Some(texture) = texture else {
                return Ok(false);
            };
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { texture.GetDesc(&mut desc) };
            // The monitor index is the DXGI output's; a different size means another monitor.
            ensure!(
                (desc.Width, desc.Height) == self.size,
                "captura AMD de {}×{}, monitor de {}×{}",
                desc.Width,
                desc.Height,
                self.size.0,
                self.size.1
            );
            self.ensure_textures(device, &texture)?;
            crate::diag::stage(crate::diag::Stage::CopyDesktop);
            unsafe { self.context.CopyResource(self.desktop.as_ref().unwrap(), &texture) };
            Ok(true)
        });
        let changed = match captured {
            Ok(changed) => changed,
            Err(err) => {
                eprintln!("Captura AMD falhou, usando Desktop Duplication: {err:#}");
                self.disable_amd_display();
                self.duplication = None;
                return Ok(false);
            }
        };
        if changed {
            self.amd_behind_since = None;
            crate::diag::new_frame();
        } else if desktop_changed
            && self
                .amd_behind_since
                .get_or_insert_with(Instant::now)
                .elapsed()
                >= AMD_NO_FRAME_TIMEOUT
        {
            eprintln!("Captura AMD sem novos quadros, usando Desktop Duplication");
            self.disable_amd_display();
            // The DXGI frame just drained may have been the last update. Reopen to get its
            // current picture even if the desktop becomes still.
            self.duplication = None;
            return Ok(false);
        }
        self.compose(device, changed, current)?;
        Ok(true)
    }

    fn amd_fullscreen_in_front(&mut self) -> bool {
        let Some(window) = self.fullscreen_window() else {
            self.fullscreen_app = None;
            return false;
        };
        let mut pid = 0;
        if unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) } == 0 {
            return false;
        }
        if let Some((cached_window, cached_pid, use_amd_display)) = self.fullscreen_app
            && cached_window == window
            && cached_pid == pid
        {
            return use_amd_display;
        }

        // Browsers and media players also cover the whole monitor during video playback.
        // Match their executables since Chromium window classes are also used by other apps.
        let use_amd_display = !process_image_name(pid)
            .as_deref()
            .is_some_and(prefers_desktop_duplication);
        self.fullscreen_app = Some((window, pid, use_amd_display));
        use_amd_display
    }

    // A window other than the desktop covering this whole monitor is in front.
    fn fullscreen_window(&self) -> Option<HWND> {
        unsafe {
            let window = GetForegroundWindow();
            if window.is_invalid() || window == GetShellWindow() {
                return None;
            }
            let mut class = [0u16; 16];
            let len = GetClassNameW(window, &mut class) as usize;
            let class = String::from_utf16_lossy(&class[..len]);
            if class == "WorkerW" || class == "Progman" {
                return None;
            }
            let mut rect = RECT::default();
            GetWindowRect(window, &mut rect).ok()?;
            let (left, top) = self.origin;
            (rect.left <= left
                && rect.top <= top
                && rect.right >= left + self.size.0 as i32
                && rect.bottom >= top + self.size.1 as i32)
                .then_some(window)
        }
    }

    // The picture handed out: the desktop plus the cursor, redone when either changed.
    fn compose(
        &mut self,
        device: &ID3D11Device,
        changed: bool,
        current: &mut Option<Frame>,
    ) -> Result<()> {
        let Some(desktop) = self.desktop.clone() else {
            return Ok(());
        };
        crate::diag::stage(crate::diag::Stage::CursorInfo);
        let cursor = self.cursor();
        let key = cursor.map(|(shape, x, y)| (shape.handle, x, y));
        if !changed && key == self.last_cursor && current.is_some() {
            return Ok(());
        }
        self.last_cursor = key;
        let frame = self.frame.clone().unwrap();
        crate::diag::stage(crate::diag::Stage::CopyFrame);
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
        if self.painter.is_none() {
            self.painter = Some(CursorPainter::new(device)?);
        }
        crate::diag::stage(crate::diag::Stage::CursorDraw);
        self.painter
            .as_mut()
            .unwrap()
            .draw(device, &self.context, frame, shape, x, y)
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

// The cursor drawn on the GPU. It used to be drawn by GDI on a GDI-compatible texture, but
// GetDC waits for the GPU with the device locked: with a game at full GPU that held the AMD
// capture thread back to ~7 fps. Now GDI draws each cursor shape once, in memory, and every
// frame only blends two small textures with a draw.
const CURSOR_SHADER: &str = r#"
Texture2D picture : register(t0);
SamplerState point_clamp : register(s0);
struct Vertex { float4 position : SV_Position; float2 uv : TEXCOORD; };
Vertex vs(uint id : SV_VertexID) {
    Vertex v;
    v.uv = float2((id << 1) & 2, id & 2);
    v.position = float4(v.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return v;
}
float4 ps(Vertex v) : SV_Target { return picture.Sample(point_clamp, v.uv); }
"#;

fn compile(entry: PCSTR, target: PCSTR) -> Result<ID3DBlob> {
    let mut code = None;
    let mut errors = None;
    let result = unsafe {
        D3DCompile(
            CURSOR_SHADER.as_ptr().cast(),
            CURSOR_SHADER.len(),
            None,
            None,
            None,
            entry,
            target,
            D3DCOMPILE_OPTIMIZATION_LEVEL3,
            0,
            &mut code,
            Some(&mut errors),
        )
    };
    if let Err(err) = result {
        let message = errors
            .map(|blob| unsafe { String::from_utf8_lossy(blob_bytes(&blob)).into_owned() })
            .unwrap_or_default();
        bail!("shader do cursor: {err} {message}");
    }
    code.context("shader do cursor vazio")
}

unsafe fn blob_bytes(blob: &ID3DBlob) -> &[u8] {
    unsafe { std::slice::from_raw_parts(blob.GetBufferPointer().cast(), blob.GetBufferSize()) }
}

// One cursor shape: its colours premultiplied by alpha, and where it inverts the screen
// (I-beam and other monochrome cursors).
struct CursorImage {
    handle: isize,
    size: (u32, u32),
    color: ID3D11ShaderResourceView,
    invert: Option<ID3D11ShaderResourceView>,
}

struct CursorPainter {
    vertex: ID3D11VertexShader,
    pixel: ID3D11PixelShader,
    sampler: ID3D11SamplerState,
    // out = cursor + screen × (1 − alpha); out = mask × (1 − screen) + screen × (1 − mask).
    blend: ID3D11BlendState,
    invert: ID3D11BlendState,
    image: Option<CursorImage>,
    target: Option<(usize, ID3D11RenderTargetView)>,
}

impl CursorPainter {
    fn new(device: &ID3D11Device) -> Result<Self> {
        let vs = compile(s!("vs"), s!("vs_4_0"))?;
        let ps = compile(s!("ps"), s!("ps_4_0"))?;
        let blend_state = |src, dest| -> Result<ID3D11BlendState> {
            let mut desc = D3D11_BLEND_DESC::default();
            desc.RenderTarget[0] = D3D11_RENDER_TARGET_BLEND_DESC {
                BlendEnable: true.into(),
                SrcBlend: src,
                DestBlend: dest,
                BlendOp: D3D11_BLEND_OP_ADD,
                SrcBlendAlpha: D3D11_BLEND_ZERO,
                DestBlendAlpha: D3D11_BLEND_ONE,
                BlendOpAlpha: D3D11_BLEND_OP_ADD,
                RenderTargetWriteMask: D3D11_COLOR_WRITE_ENABLE_ALL.0 as u8,
            };
            let mut state = None;
            unsafe { device.CreateBlendState(&desc, Some(&mut state))? };
            Ok(state.unwrap())
        };
        unsafe {
            let (mut vertex, mut pixel, mut sampler) = (None, None, None);
            device.CreateVertexShader(blob_bytes(&vs), None, Some(&mut vertex))?;
            device.CreatePixelShader(blob_bytes(&ps), None, Some(&mut pixel))?;
            device.CreateSamplerState(
                &D3D11_SAMPLER_DESC {
                    Filter: D3D11_FILTER_MIN_MAG_MIP_POINT,
                    AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                    MaxLOD: f32::MAX,
                    ..Default::default()
                },
                Some(&mut sampler),
            )?;
            Ok(Self {
                vertex: vertex.unwrap(),
                pixel: pixel.unwrap(),
                sampler: sampler.unwrap(),
                blend: blend_state(D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA)?,
                invert: blend_state(D3D11_BLEND_INV_DEST_COLOR, D3D11_BLEND_INV_SRC_COLOR)?,
                image: None,
                target: None,
            })
        }
    }

    fn draw(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        frame: &ID3D11Texture2D,
        shape: CursorShape,
        x: i32,
        y: i32,
    ) -> Result<()> {
        if self.image.as_ref().is_none_or(|image| image.handle != shape.handle) {
            self.image = Some(cursor_image(device, shape)?);
        }
        let key = frame.as_raw() as usize;
        if self.target.as_ref().is_none_or(|(cached, _)| *cached != key) {
            let mut view = None;
            unsafe { device.CreateRenderTargetView(frame, None, Some(&mut view))? };
            self.target = Some((key, view.unwrap()));
        }
        let image = self.image.as_ref().unwrap();
        let target = &self.target.as_ref().unwrap().1;
        unsafe {
            context.IASetInputLayout(None);
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vertex, None);
            context.PSSetShader(&self.pixel, None);
            context.PSSetSamplers(0, Some(&[Some(self.sampler.clone())]));
            context.RSSetState(None);
            context.OMSetDepthStencilState(None, 0);
            context.OMSetRenderTargets(Some(&[Some(target.clone())]), None);
            context.RSSetViewports(Some(&[D3D11_VIEWPORT {
                TopLeftX: x as f32,
                TopLeftY: y as f32,
                Width: image.size.0 as f32,
                Height: image.size.1 as f32,
                MinDepth: 0.0,
                MaxDepth: 1.0,
            }]));
            for (view, blend) in [(Some(&image.color), &self.blend), (image.invert.as_ref(), &self.invert)] {
                let Some(view) = view else { continue };
                context.OMSetBlendState(blend, None, u32::MAX);
                context.PSSetShaderResources(0, Some(&[Some(view.clone())]));
                context.Draw(3, 0);
            }
            // Leave nothing bound: the frame goes on to the converter.
            context.OMSetRenderTargets(None, None);
            context.PSSetShaderResources(0, Some(&[None]));
            context.OMSetBlendState(None, None, u32::MAX);
        }
        Ok(())
    }
}

// GDI draws the cursor in memory over black and over white; the two results give each pixel's
// colour and alpha, and the pixels that came out lighter over black are the inverting ones.
fn cursor_image(device: &ID3D11Device, shape: CursorShape) -> Result<CursorImage> {
    let (w, h) = shape.size;
    let render = |background: u8| -> Result<Vec<u8>> {
        unsafe {
            let dc = CreateCompatibleDC(None);
            ensure!(!dc.is_invalid(), "CreateCompatibleDC");
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w as i32,
                    biHeight: -(h as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0);
            let result = (|| -> Result<Vec<u8>> {
                let bitmap = bitmap?;
                let old = SelectObject(dc, bitmap.into());
                let pixels = std::slice::from_raw_parts_mut(bits.cast::<u8>(), (w * h * 4) as usize);
                pixels.fill(background);
                let drawn = DrawIconEx(dc, 0, 0, HICON(shape.handle as *mut _), 0, 0, 0, None, DI_NORMAL);
                let _ = GdiFlush();
                let copy = pixels.to_vec();
                SelectObject(dc, old);
                let _ = DeleteObject(bitmap.into());
                drawn?;
                Ok(copy)
            })();
            let _ = DeleteDC(dc);
            result
        }
    };
    let black = render(0)?;
    let white = render(255)?;
    let mut color = vec![0u8; black.len()];
    let mut invert = vec![0u8; black.len()];
    let mut inverts = false;
    for i in (0..black.len()).step_by(4) {
        let (b, wh) = (&black[i..i + 3], &white[i..i + 3]);
        if b.iter().zip(wh).any(|(b, w)| b > w) {
            invert[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
            inverts = true;
            continue;
        }
        let spread = b.iter().zip(wh).map(|(b, w)| w - b).max().unwrap_or(0);
        color[i..i + 3].copy_from_slice(b);
        color[i + 3] = 255 - spread;
    }
    let upload = |data: &[u8]| -> Result<ID3D11ShaderResourceView> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_IMMUTABLE,
            BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
            ..Default::default()
        };
        let mut texture = None;
        let mut view = None;
        unsafe {
            device.CreateTexture2D(
                &desc,
                Some(&D3D11_SUBRESOURCE_DATA {
                    pSysMem: data.as_ptr().cast(),
                    SysMemPitch: w * 4,
                    SysMemSlicePitch: 0,
                }),
                Some(&mut texture),
            )?;
            device.CreateShaderResourceView(&texture.unwrap(), None, Some(&mut view))?;
        }
        Ok(view.unwrap())
    };
    Ok(CursorImage {
        handle: shape.handle,
        size: shape.size,
        color: upload(&color)?,
        invert: if inverts { Some(upload(&invert)?) } else { None },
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

#[cfg(test)]
mod tests {
    use super::{prefers_desktop_duplication, process_image_name};

    #[test]
    fn fullscreen_browser_or_player_prefers_desktop_duplication() {
        for image in [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files\BraveSoftware\Brave-Browser\Application\BRAVE.EXE",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Mozilla Firefox\firefox.exe",
            r"D:\Apps\VLC\vlc.exe",
        ] {
            assert!(prefers_desktop_duplication(image), "{image}");
        }

        for image in [
            r"C:\Games\Fortnite\FortniteClient-Win64-Shipping.exe",
            r"C:\Games\chrome.exe\Game.exe",
        ] {
            assert!(!prefers_desktop_duplication(image), "{image}");
        }
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop with DXGI and WGC"]
    fn failed_desktop_duplication_opens_wgc_on_the_same_device() -> anyhow::Result<()> {
        use super::{Backend, Capture, Frame, Source};
        use std::{
            thread,
            time::{Duration, Instant},
        };
        use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};

        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        let result = (|| -> anyhow::Result<()> {
            let mut capture = Capture::new(Source::Index(0), 30)?;
            let size = capture.size();
            let Backend::Duplication(duplication) = &mut capture.backend else {
                anyhow::bail!("test requires Desktop Duplication to start");
            };
            let mut current = None;
            let deadline = Instant::now() + Duration::from_secs(2);
            while current.is_none() && Instant::now() < deadline {
                duplication.latest(&capture.device, &mut current)?;
                thread::sleep(Duration::from_millis(15));
            }
            assert!(matches!(current, Some(Frame::Texture(_))));

            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                let simulated = Err(anyhow::anyhow!("simulated DXGI capture failure"));
                if let Some(wgc) =
                    duplication.recover_with_wgc(&capture.device, &mut current, simulated)?
                {
                    assert_eq!(wgc.size, size);
                    assert!(matches!(current, Some(Frame::Wgc(_))));
                    return Ok(());
                }
                assert!(matches!(current, Some(Frame::Texture(_))));
                thread::sleep(Duration::from_millis(15));
            }
            anyhow::bail!("WGC fallback produced no frame")
        })();
        unsafe { RoUninitialize() };
        result
    }

    #[test]
    fn process_lookup_returns_the_windows_executable_path() {
        let image = process_image_name(std::process::id()).unwrap();
        let current = std::env::current_exe().unwrap();
        assert!(
            image.eq_ignore_ascii_case(&current.to_string_lossy()),
            "{image} != {}",
            current.display()
        );
    }
}
