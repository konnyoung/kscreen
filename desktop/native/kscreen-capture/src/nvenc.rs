mod ffi;

use std::{ffi::CStr, mem, ptr, slice};

use anyhow::{Context, Result, bail, ensure};
use windows::{
    Win32::{
        Foundation::{FreeLibrary, HMODULE},
        Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D},
        System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
    },
    core::{Interface, s, w},
};

use crate::protocol::Profile;

struct Library(HMODULE);

impl Drop for Library {
    fn drop(&mut self) {
        let _ = unsafe { FreeLibrary(self.0) };
    }
}

pub struct Runtime {
    functions: ffi::Functions,
    device: ID3D11Device,
    _library: Library,
}

impl Runtime {
    pub fn new(device: &ID3D11Device) -> Result<Self> {
        let library = Library(
            unsafe { LoadLibraryExW(w!("nvEncodeAPI64.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
                .context("nvEncodeAPI64.dll ausente ou indisponível")?,
        );
        let (max_version, create) = unsafe {
            (
                mem::transmute::<_, ffi::GetMaxVersion>(
                    GetProcAddress(library.0, s!("NvEncodeAPIGetMaxSupportedVersion"))
                        .context("NvEncodeAPIGetMaxSupportedVersion ausente")?,
                ),
                mem::transmute::<_, ffi::CreateInstance>(
                    GetProcAddress(library.0, s!("NvEncodeAPICreateInstance"))
                        .context("NvEncodeAPICreateInstance ausente")?,
                ),
            )
        };
        let mut supported = 0;
        let status = unsafe { max_version(&mut supported) };
        ensure!(
            status == ffi::OK,
            "NvEncodeAPIGetMaxSupportedVersion: resultado {status}"
        );
        ensure!(
            supported >= ffi::MIN_DRIVER_API,
            "o driver suporta NVENC {}.{}, o helper requer 12.0",
            supported >> 4,
            supported & 15
        );
        let mut functions = ffi::Functions::new();
        let status = unsafe { create(&mut functions) };
        ensure!(
            status == ffi::OK,
            "NvEncodeAPICreateInstance: resultado {status}"
        );
        ensure!(
            functions.open.is_some()
                && functions.preset.is_some()
                && functions.initialize.is_some()
                && functions.create_bitstream.is_some()
                && functions.destroy_bitstream.is_some()
                && functions.register.is_some()
                && functions.unregister.is_some()
                && functions.map.is_some()
                && functions.unmap.is_some()
                && functions.encode.is_some()
                && functions.lock.is_some()
                && functions.unlock.is_some()
                && functions.reconfigure.is_some()
                && functions.destroy.is_some(),
            "tabela de funções NVENC incompleta"
        );
        Ok(Self {
            functions,
            device: device.clone(),
            _library: library,
        })
    }

    pub fn encoder(
        &self,
        size: (u32, u32),
        fps: u32,
        bitrate: u32,
        level: u32,
        profile: Profile,
    ) -> Result<Encoder<'_>> {
        Encoder::new(
            &self.functions,
            &self.device,
            size,
            fps,
            bitrate,
            level,
            profile,
        )
    }
}

struct Input {
    texture: ID3D11Texture2D,
    registered: ffi::Handle,
}

pub struct Encoder<'a> {
    api: &'a ffi::Functions,
    session: ffi::Handle,
    bitstream: ffi::Handle,
    input: Option<Input>,
    mapped: ffi::Handle,
    pending: bool,
    locked: bool,
    initialized: bool,
    drained: bool,
    size: (u32, u32),
    fps: u32,
    config: ffi::Config,
}

impl<'a> Encoder<'a> {
    fn new(
        api: &'a ffi::Functions,
        device: &ID3D11Device,
        size: (u32, u32),
        fps: u32,
        bitrate: u32,
        level: u32,
        profile: Profile,
    ) -> Result<Self> {
        let mut open = ffi::OpenSession::new();
        open.device_type = ffi::DEVICE_DIRECTX;
        open.device = device.as_raw();
        open.api_version = ffi::API_VERSION;
        let mut encoder = Self {
            api,
            size,
            fps,
            config: ffi::Config::new(),
            session: ptr::null_mut(),
            bitstream: ptr::null_mut(),
            input: None,
            mapped: ptr::null_mut(),
            pending: false,
            locked: false,
            initialized: false,
            drained: false,
        };
        let status = unsafe { api.open.unwrap()(&mut open, &mut encoder.session) };
        encoder.check("OpenEncodeSessionEx", status)?;
        ensure!(!encoder.session.is_null(), "NVENC retornou sessão nula");

        let mut preset = ffi::Preset::new();
        preset.config.version = ffi::Config::VERSION;
        encoder.check("GetEncodePresetConfigEx", unsafe {
            api.preset.unwrap()(
                encoder.session,
                ffi::H264,
                ffi::PRESET_P1,
                ffi::TUNING_ULTRA_LOW_LATENCY,
                &mut preset,
            )
        })?;
        let mut config = preset.config;
        configure(&mut config, profile, level, bitrate);
        let mut initialize = encoder.initialize_params(&mut config);
        encoder.check("InitializeEncoder", unsafe {
            api.initialize.unwrap()(encoder.session, &mut initialize)
        })?;
        encoder.initialized = true;
        encoder.config = config;

        let mut bitstream = ffi::CreateBitstream::new();
        encoder.check("CreateBitstreamBuffer", unsafe {
            api.create_bitstream.unwrap()(encoder.session, &mut bitstream)
        })?;
        encoder.bitstream = bitstream.bitstream;
        ensure!(
            !encoder.bitstream.is_null(),
            "NVENC retornou buffer de saída nulo"
        );
        Ok(encoder)
    }

    fn initialize_params(&self, config: &mut ffi::Config) -> ffi::Initialize {
        let mut init = ffi::Initialize::new();
        init.codec = ffi::H264;
        init.preset = ffi::PRESET_P1;
        (init.width, init.height) = self.size;
        (init.dar_width, init.dar_height) = self.size;
        (init.max_width, init.max_height) = self.size;
        init.fps_num = self.fps;
        init.fps_den = 1;
        init.enable_ptd = 1;
        init.tuning = ffi::TUNING_ULTRA_LOW_LATENCY;
        init.format = ffi::FORMAT_NV12;
        init.config = config;
        init
    }

    fn check(&self, operation: &str, status: ffi::Status) -> Result<()> {
        if status == ffi::OK {
            return Ok(());
        }
        if !self.session.is_null() {
            if let Some(last_error) = self.api.last_error {
                let message = unsafe { last_error(self.session) };
                if !message.is_null() {
                    let message = unsafe { CStr::from_ptr(message) }.to_string_lossy();
                    if !message.is_empty() {
                        bail!("NVENC {operation}: resultado {status} ({message})");
                    }
                }
            }
        }
        bail!("NVENC {operation}: resultado {status}");
    }

    pub fn set_bitrate(&mut self, bitrate: u32) -> Result<()> {
        let mut config = self.config;
        set_rate_control(&mut config, bitrate);
        let mut params = ffi::Reconfigure::new();
        params.initialize = self.initialize_params(&mut config);
        // Leave the current reference chain intact when updating the bitrate.
        self.check("ReconfigureEncoder", unsafe {
            self.api.reconfigure.unwrap()(self.session, &mut params)
        })?;
        self.config = config;
        Ok(())
    }

    pub fn texture(&self) -> Option<&ID3D11Texture2D> {
        self.input.as_ref().map(|input| &input.texture)
    }

    fn register(&mut self, texture: &ID3D11Texture2D) -> Result<ffi::Handle> {
        if let Some(input) = &self.input {
            if input.texture.as_raw() == texture.as_raw() {
                return Ok(input.registered);
            }
            self.check("UnregisterResource", unsafe {
                self.api.unregister.unwrap()(self.session, input.registered)
            })?;
            self.input = None;
        }
        let mut resource = ffi::RegisterResource::new();
        resource.resource_type = ffi::RESOURCE_DIRECTX;
        (resource.width, resource.height) = self.size;
        resource.resource = texture.as_raw();
        resource.format = ffi::FORMAT_NV12;
        resource.usage = ffi::INPUT_IMAGE;
        self.check("RegisterResource", unsafe {
            self.api.register.unwrap()(self.session, &mut resource)
        })?;
        ensure!(
            !resource.registered.is_null(),
            "NVENC retornou registro de textura nulo"
        );
        self.input = Some(Input {
            texture: texture.clone(),
            registered: resource.registered,
        });
        Ok(resource.registered)
    }

    fn unmap(&mut self) -> Result<()> {
        if !self.mapped.is_null() {
            self.check("UnmapInputResource", unsafe {
                self.api.unmap.unwrap()(self.session, self.mapped)
            })?;
            self.mapped = ptr::null_mut();
        }
        Ok(())
    }

    pub fn submit(&mut self, texture: &ID3D11Texture2D, pts: i64, idr: bool) -> Result<bool> {
        ensure!(
            self.mapped.is_null() && !self.drained,
            "NVENC já tem quadro pendente ou foi encerrado"
        );
        let mut map = ffi::MapResource::new();
        map.registered = self.register(texture)?;
        self.check("MapInputResource", unsafe {
            self.api.map.unwrap()(self.session, &mut map)
        })?;
        self.mapped = map.mapped;
        ensure!(
            !self.mapped.is_null() && map.format == ffi::FORMAT_NV12,
            "NVENC retornou mapeamento NV12 inválido"
        );

        let mut picture = ffi::Picture::new();
        (picture.width, picture.height) = self.size;
        picture.pitch = picture.width;
        picture.input = self.mapped;
        picture.output = self.bitstream;
        picture.format = map.format;
        picture.structure = ffi::FRAME;
        picture.timestamp = pts as u64;
        picture.duration = 10_000_000 / u64::from(self.fps);
        if idr {
            picture.flags = ffi::FORCE_IDR | ffi::OUTPUT_SPS_PPS;
        }
        let status = unsafe { self.api.encode.unwrap()(self.session, &mut picture) };
        match status {
            ffi::OK => {
                self.pending = true;
                Ok(true)
            }
            ffi::ENCODER_BUSY => {
                self.unmap()?;
                Ok(false)
            }
            ffi::NEED_MORE_INPUT => {
                // This synchronous encoder has only one in-flight resource. If the preset
                // needs to queue frames after zero-reorder configuration, close the session.
                self.drain()
                    .context("NVENC adiou a saída apesar do preset sem reordenação")?;
                self.pending = true;
                bail!("NVENC adiou a saída apesar do preset sem reordenação");
            }
            status => {
                self.unmap()?;
                self.check("EncodePicture", status)?;
                Ok(false)
            }
        }
    }

    pub fn drain(&mut self) -> Result<()> {
        if self.drained {
            return Ok(());
        }
        let mut eos = ffi::Picture::new();
        eos.flags = ffi::END_OF_STREAM;
        self.check("EncodePicture(EOS)", unsafe {
            self.api.encode.unwrap()(self.session, &mut eos)
        })?;
        self.drained = true;
        Ok(())
    }

    pub fn output(&mut self, mut write: impl FnMut(i64, &[u8]) -> Result<()>) -> Result<bool> {
        if self.pending {
            let mut lock = ffi::LockBitstream::new();
            lock.bitstream = self.bitstream;
            self.check("LockBitstream", unsafe {
                self.api.lock.unwrap()(self.session, &mut lock)
            })?;
            self.pending = false;
            self.locked = true;
            let result = if lock.data.is_null() || !(1..=16 * 1024 * 1024).contains(&lock.size) {
                Err(anyhow::anyhow!("NVENC retornou bitstream inválido"))
            } else {
                write(lock.timestamp as i64, unsafe {
                    slice::from_raw_parts(lock.data, lock.size as usize)
                })
            };
            self.check("UnlockBitstream", unsafe {
                self.api.unlock.unwrap()(self.session, self.bitstream)
            })?;
            self.locked = false;
            self.unmap()?;
            result?;
        }
        Ok(self.drained)
    }
}

impl Drop for Encoder<'_> {
    fn drop(&mut self) {
        if self.session.is_null() {
            return;
        }
        if self.pending {
            let _ = self.output(|_, _| Ok(()));
        }
        if self.locked {
            let _ = unsafe { self.api.unlock.unwrap()(self.session, self.bitstream) };
        }
        if self.initialized {
            let _ = self.drain();
        }
        let _ = self.unmap();
        if let Some(input) = &self.input {
            let _ = unsafe { self.api.unregister.unwrap()(self.session, input.registered) };
        }
        if !self.bitstream.is_null() {
            let _ = unsafe { self.api.destroy_bitstream.unwrap()(self.session, self.bitstream) };
        }
        let _ = unsafe { self.api.destroy.unwrap()(self.session) };
    }
}

fn configure(config: &mut ffi::Config, profile: Profile, level: u32, bitrate: u32) {
    config.profile = match profile {
        Profile::High => ffi::HIGH,
        Profile::Main => ffi::MAIN,
        Profile::ConstrainedBaseline => ffi::BASELINE,
    };
    config.gop_length = u32::MAX;
    config.frame_interval_p = 1;
    config.field_mode = ffi::FRAME;
    config.rc.flags = ffi::ZERO_REORDER_DELAY;
    config.rc.lookahead_depth = 0;
    config.rc.multipass = 0;
    set_rate_control(config, bitrate);

    config.h264.flags = ffi::REPEAT_SPS_PPS;
    config.h264.level = level;
    config.h264.idr_period = u32::MAX;
    config.h264.temporal_layers = 1;
    config.h264.chroma_format = 1;
    if profile == Profile::ConstrainedBaseline {
        config.h264.entropy = ffi::CAVLC;
    }
    // Match the Video Processor's limited-range BT.709 NV12 output.
    let vui = &mut config.h264.vui;
    vui.signal_type_present = 1;
    vui.video_format = 5;
    vui.full_range = 0;
    vui.colour_description_present = 1;
    vui.primaries = 1;
    vui.transfer = 1;
    vui.matrix = 1;
}

fn set_rate_control(config: &mut ffi::Config, bitrate: u32) {
    config.rc.mode = ffi::CBR;
    config.rc.average_bitrate = bitrate;
    config.rc.max_bitrate = bitrate;
    config.rc.vbv_size = bitrate / 5;
    config.rc.vbv_delay = config.rc.vbv_size;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configures_unreordered_h264_and_live_bitrate_updates() {
        let mut config = ffi::Config::new();
        configure(&mut config, Profile::ConstrainedBaseline, 31, 3_000_000);
        assert_eq!(config.profile, ffi::BASELINE);
        assert_eq!(config.frame_interval_p, 1);
        assert_eq!(config.gop_length, u32::MAX);
        assert_eq!(config.rc.flags, ffi::ZERO_REORDER_DELAY);
        assert_eq!(config.h264.flags, ffi::REPEAT_SPS_PPS);
        assert_eq!(config.h264.level, 31);
        set_rate_control(&mut config, 1_000_000);
        assert_eq!(config.rc.average_bitrate, 1_000_000);
        assert_eq!(config.rc.vbv_size, 200_000);
        assert_eq!(config.h264.idr_period, u32::MAX);
    }
}
