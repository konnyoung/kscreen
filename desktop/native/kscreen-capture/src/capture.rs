use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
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
                Common::*, CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, IDXGIAdapter, IDXGIDevice,
                IDXGIFactory1,
            },
            Gdi::{
                MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, MonitorFromPoint,
                MonitorFromWindow,
            },
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::{IsIconic, IsWindow},
    },
    core::{Interface, factory},
};

pub enum Source {
    Index(usize),
    Origin(i32, i32),
    Window(usize),
}

pub struct Capture {
    item: GraphicsCaptureItem,
    closed_token: i64,
    closed: Arc<AtomicBool>,
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    pub device: ID3D11Device,
    pub vendor_id: u32,
    window: Option<HWND>,
    winrt_device: IDirect3DDevice,
    size: (u32, u32),
}

impl Capture {
    pub fn new(source: Source) -> Result<Self> {
        ensure!(
            GraphicsCaptureSession::IsSupported()?,
            "WGC indisponível nesta sessão"
        );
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
                    monitors.push((adapter.clone(), desc));
                }
            }
        }
        monitors.sort_by_key(|(_, desc)| desc.Monitor != primary);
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
            Source::Origin(x, y) => monitors
                .iter()
                .find(|(_, d)| d.DesktopCoordinates.left == x && d.DesktopCoordinates.top == y),
            Source::Window(_) => {
                let target =
                    unsafe { MonitorFromWindow(window.unwrap(), MONITOR_DEFAULTTONEAREST) };
                monitors.iter().find(|(_, d)| d.Monitor == target)
            }
        };
        let Some((adapter, desc)) = selected else {
            bail!("monitor não encontrado no DXGI")
        };
        let adapter_desc = unsafe { adapter.GetDesc1()? };
        eprintln!(
            "Adaptador DXGI: {}",
            String::from_utf16_lossy(&adapter_desc.Description).trim_end_matches('\0')
        );
        let vendor_id = adapter_desc.VendorId;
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
            device,
            vendor_id,
            window,
            winrt_device,
            size: (size.Width as u32, size.Height as u32),
        })
    }

    pub fn is_window(&self) -> bool {
        self.window.is_some()
    }

    pub fn paused(&self) -> Result<bool> {
        ensure!(
            !self.closed.load(Ordering::Relaxed),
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

    pub fn reset_pool(&self) -> Result<()> {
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

    pub fn latest(&mut self, current: &mut Option<Direct3D11CaptureFrame>) -> Result<()> {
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
                    *current = Some(frame);
                }
                // The frame pool returns S_OK with a null interface when empty.
                Err(err) if err.code().is_ok() => break,
                Err(err) => return Err(err.into()),
            }
        }
        Ok(())
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.closed_token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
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
        frame: &Direct3D11CaptureFrame,
        reuse: Option<&ID3D11Texture2D>,
    ) -> Result<ID3D11Texture2D> {
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let source: ID3D11Texture2D =
            unsafe { access.GetInterface().context("textura BGRA do WGC")? };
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
