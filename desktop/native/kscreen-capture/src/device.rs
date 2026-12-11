// Capture devices on Windows (capture cards, webcams) through Media Foundation. The Source Reader
// runs on the encoder's D3D11 device and hands out BGRA: MJPEG is decoded and YUV converted by
// Media Foundation (on the GPU when the driver allows), so the frames enter the same
// Converter → AMF/NVENC path as a captured screen. Cameras that only exist in DirectShow
// (OBS Virtual Camera on Windows 10) are not listed here: the page sends those through Chromium.
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use anyhow::{Context, Result, bail};
use serde::Serialize;

use crate::modes::{Mode, best_mode};
use windows::{
    Win32::{
        Graphics::{Direct3D11::*, Dxgi::Common::*},
        Media::MediaFoundation::*,
        System::Com::CoTaskMemFree,
    },
    core::{GUID, Interface, PWSTR},
};

pub struct Started;

impl Started {
    pub fn new() -> Result<Self> {
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL).context("MFStartup")? };
        Ok(Self)
    }
}

impl Drop for Started {
    fn drop(&mut self) {
        let _ = unsafe { MFShutdown() };
    }
}

#[derive(Serialize)]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
}

fn string(activate: &IMFActivate, key: &GUID) -> Result<String> {
    let mut value = PWSTR::null();
    let mut length = 0;
    unsafe {
        activate.GetAllocatedString(key, &mut value, &mut length)?;
        let text = value.to_string();
        CoTaskMemFree(Some(value.0 as _));
        Ok(text?)
    }
}

fn video_sources() -> Result<Vec<IMFActivate>> {
    let mut attributes = None;
    unsafe {
        MFCreateAttributes(&mut attributes, 1)?;
        let attributes = attributes.unwrap();
        attributes.SetGUID(
            &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
            &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
        )?;
        let mut array = std::ptr::null_mut();
        let mut count = 0;
        MFEnumDeviceSources(&attributes, &mut array, &mut count)?;
        let mut sources = Vec::new();
        for index in 0..count as usize {
            if let Some(activate) = (*array.add(index)).take() {
                sources.push(activate);
            }
        }
        CoTaskMemFree(Some(array as _));
        Ok(sources)
    }
}

pub fn list() -> Result<Vec<DeviceInfo>> {
    let _mf = Started::new()?;
    video_sources()?
        .iter()
        .map(|activate| {
            Ok(DeviceInfo {
                id: string(activate, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK)?,
                name: string(activate, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME)?,
            })
        })
        .collect()
}

fn format_rank(subtype: &GUID) -> u32 {
    match *subtype {
        s if s == MFVideoFormat_NV12 => 3,
        s if s == MFVideoFormat_YUY2 => 2,
        s if s == MFVideoFormat_MJPG => 1,
        _ => 0,
    }
}


const STREAM: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

// The size of the pictures the reader hands out now.
fn current_size(reader: &IMFSourceReader) -> Option<(u32, u32)> {
    let media = unsafe { reader.GetCurrentMediaType(STREAM) }.ok()?;
    let size = unsafe { media.GetUINT64(&MF_MT_FRAME_SIZE) }.ok()?;
    let (width, height) = ((size >> 32) as u32, size as u32);
    (width >= 2 && height >= 2).then_some((width, height))
}

struct Shared {
    frames: u64,
    error: Option<String>,
    // The helper's copy of the newest picture, in the format Media Foundation hands out
    // (BGRX on the GPU path): a copy between formats would silently do nothing.
    texture: Option<ID3D11Texture2D>,
    // The picture's size as the device reports it now (a capture card follows its input).
    size: (u32, u32),
}

unsafe impl Send for Shared {}

pub struct Device {
    pub size: (u32, u32),
    shared: Arc<Mutex<Shared>>,
    stop: Arc<AtomicBool>,
    source: IMFMediaSource,
    seen: u64,
    _mf: Started,
}

struct Reader {
    reader: IMFSourceReader,
    device: ID3D11Device,
    texture: Option<ID3D11Texture2D>,
    size: (u32, u32),
}

// Media Foundation and D3D11 objects here are free-threaded (MTA, multithread-protected device).
unsafe impl Send for Reader {}

impl Device {
    pub fn open(link: &str, device: &ID3D11Device, fps: u32) -> Result<Self> {
        let mf = Started::new()?;
        let activate = video_sources()?
            .into_iter()
            .find(|a| {
                string(a, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK)
                    .is_ok_and(|id| id.eq_ignore_ascii_case(link))
            })
            .context("dispositivo não encontrado (desconectado?)")?;
        let name = string(&activate, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME).unwrap_or_default();
        unsafe {
            let source: IMFMediaSource = activate.ActivateObject().context("abrir o dispositivo")?;
            let mut token = 0;
            let mut manager = None;
            MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
            let manager = manager.unwrap();
            manager.ResetDevice(device, token)?;
            let mut attributes = None;
            MFCreateAttributes(&mut attributes, 4)?;
            let attributes = attributes.unwrap();
            attributes.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, &manager)?;
            attributes.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)?;
            attributes.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
            attributes.SetUINT32(&MF_LOW_LATENCY, 1)?;
            let reader = MFCreateSourceReaderFromMediaSource(&source, &attributes)
                .context("Source Reader")?;

            let mut types = Vec::new();
            let mut modes = Vec::new();
            for index in 0.. {
                let Ok(native) = reader.GetNativeMediaType(STREAM, index) else {
                    break;
                };
                let (Ok(subtype), Ok(size), Ok(rate)) = (
                    native.GetGUID(&MF_MT_SUBTYPE),
                    native.GetUINT64(&MF_MT_FRAME_SIZE),
                    native.GetUINT64(&MF_MT_FRAME_RATE),
                ) else {
                    continue;
                };
                let (num, den) = ((rate >> 32) as u32, rate as u32);
                if den == 0 {
                    continue;
                }
                modes.push(Mode {
                    width: (size >> 32) as u32,
                    height: size as u32,
                    fps: f64::from(num) / f64::from(den),
                    rank: format_rank(&subtype),
                });
                types.push(native);
            }
            let chosen = best_mode(&modes, fps).context("dispositivo sem modo de vídeo")?;
            let mode = modes[chosen];
            reader
                .SetCurrentMediaType(STREAM, None, &types[chosen])
                .context("modo do dispositivo")?;
            let output = MFCreateMediaType()?;
            output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            output.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;
            reader
                .SetCurrentMediaType(STREAM, None, &output)
                .context("conversão para BGRA")?;
            reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
            reader.SetStreamSelection(STREAM, true)?;
            eprintln!(
                "Dispositivo \"{name}\": {}×{} a {:.2} fps ({})",
                mode.width,
                mode.height,
                mode.fps,
                ["outro formato", "MJPEG", "YUY2", "NV12"][mode.rank as usize]
            );

            // The size Media Foundation says it will hand out, not the mode's: that is the
            // picture the device sends, whole.
            let size = current_size(&reader).unwrap_or((mode.width, mode.height));
            let shared = Arc::new(Mutex::new(Shared {
                frames: 0,
                error: None,
                texture: None,
                size,
            }));
            let stop = Arc::new(AtomicBool::new(false));
            let work = Reader {
                reader,
                device: device.clone(),
                texture: None,
                size,
            };
            let (thread_shared, thread_stop) = (shared.clone(), stop.clone());
            thread::spawn(move || {
                let mut work = work;
                let result = work.run(&thread_shared, &thread_stop);
                if let Err(err) = result
                    && !thread_stop.load(Ordering::Relaxed)
                {
                    thread_shared.lock().unwrap().error = Some(format!("{err:#}"));
                }
            });
            Ok(Self {
                size,
                shared,
                stop,
                source,
                seen: 0,
                _mf: mf,
            })
        }
    }

    // The newest picture, if one arrived since the last call.
    pub fn latest(&mut self) -> Result<Option<ID3D11Texture2D>> {
        let shared = self.shared.lock().unwrap();
        if let Some(error) = &shared.error {
            bail!("{error}");
        }
        if shared.frames == self.seen {
            return Ok(None);
        }
        self.seen = shared.frames;
        self.size = shared.size;
        Ok(shared.texture.clone())
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // Unblocks the reader thread's ReadSample.
        let _ = unsafe { self.source.Shutdown() };
    }
}

impl Reader {
    // The copy target, created on the first picture in its format.
    fn target(&mut self, format: DXGI_FORMAT, shared: &Mutex<Shared>) -> Result<ID3D11Texture2D> {
        if let Some(texture) = &self.texture {
            return Ok(texture.clone());
        }
        let mut texture = None;
        unsafe {
            self.device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: self.size.0,
                    Height: self.size.1,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: format,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
                    ..Default::default()
                },
                None,
                Some(&mut texture),
            )?;
        }
        let texture = texture.unwrap();
        self.texture = Some(texture.clone());
        shared.lock().unwrap().texture = Some(texture.clone());
        Ok(texture)
    }

    fn run(&mut self, shared: &Mutex<Shared>, stop: &AtomicBool) -> Result<()> {
        let context = unsafe { self.device.GetImmediateContext()? };
        while !stop.load(Ordering::Relaxed) {
            let mut flags = 0;
            let mut sample = None;
            unsafe {
                self.reader
                    .ReadSample(STREAM, 0, None, Some(&mut flags), None, Some(&mut sample))
                    .context("leitura do dispositivo")?;
            }
            if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
                bail!("o dispositivo parou de enviar vídeo");
            }
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                bail!("dispositivo desconectado");
            }
            // The device changed its picture (a capture card's input changed resolution): take
            // the new size, or the copy would cut it to the old one.
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0
                && let Some(size) = current_size(&self.reader)
                && size != self.size
            {
                eprintln!("Dispositivo mudou para {}×{}", size.0, size.1);
                self.size = size;
                self.texture = None;
                let mut shared = shared.lock().unwrap();
                shared.texture = None;
                shared.size = size;
            }
            let Some(sample) = sample else { continue };
            unsafe {
                let buffer = sample.GetBufferByIndex(0)?;
                if let Ok(dxgi) = buffer.cast::<IMFDXGIBuffer>() {
                    let mut resource = std::ptr::null_mut();
                    dxgi.GetResource(&ID3D11Texture2D::IID, &mut resource)?;
                    let source = ID3D11Texture2D::from_raw(resource);
                    let index = dxgi.GetSubresourceIndex()?;
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    source.GetDesc(&mut desc);
                    let target = self.target(desc.Format, shared)?;
                    let box_ = D3D11_BOX {
                        right: self.size.0,
                        bottom: self.size.1,
                        back: 1,
                        ..Default::default()
                    };
                    context.CopySubresourceRegion(
                        &target,
                        0,
                        0,
                        0,
                        0,
                        &source,
                        index,
                        Some(&box_),
                    );
                } else {
                    // A system-memory picture (software decoder): upload it.
                    let buffer2d: IMF2DBuffer = buffer.cast().context("buffer de vídeo")?;
                    // RGB32 in memory is BGRX.
                    let target = self.target(DXGI_FORMAT_B8G8R8X8_UNORM, shared)?;
                    let mut scanline = std::ptr::null_mut();
                    let mut pitch = 0;
                    buffer2d.Lock2D(&mut scanline, &mut pitch)?;
                    let first = if pitch < 0 {
                        scanline.offset(pitch as isize * (self.size.1 as isize - 1))
                    } else {
                        scanline
                    };
                    context.UpdateSubresource(
                        &target,
                        0,
                        None,
                        first as _,
                        pitch.unsigned_abs(),
                        0,
                    );
                    buffer2d.Unlock2D()?;
                }
                context.Flush();
            }
            shared.lock().unwrap().frames += 1;
        }
        Ok(())
    }
}
