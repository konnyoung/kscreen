//! Windows x64 ABI of nvEncodeAPI.h, Video Codec SDK 12.0.
//! Only fields used by the D3D11 H.264 encoder are exposed. The opaque regions retain
//! the sizes, alignment and offsets of the corresponding SDK fields.

use std::ffi::{c_char, c_void};
use windows::core::GUID;

pub type Handle = *mut c_void;
pub type Status = i32;
pub type GetMaxVersion = unsafe extern "system" fn(*mut u32) -> Status;
pub type CreateInstance = unsafe extern "system" fn(*mut Functions) -> Status;
type ParamsFn<T> = unsafe extern "system" fn(Handle, *mut T) -> Status;
type HandleFn = unsafe extern "system" fn(Handle, Handle) -> Status;

pub const API_VERSION: u32 = 12;
pub const MIN_DRIVER_API: u32 = 12 << 4;
pub const OK: Status = 0;
pub const NEED_MORE_INPUT: Status = 17;
pub const ENCODER_BUSY: Status = 18;
pub const DEVICE_DIRECTX: u32 = 0;
pub const RESOURCE_DIRECTX: u32 = 0;
pub const FORMAT_NV12: u32 = 1;
pub const INPUT_IMAGE: u32 = 0;
pub const FRAME: u32 = 1;
pub const FORCE_IDR: u32 = 2;
pub const OUTPUT_SPS_PPS: u32 = 4;
pub const END_OF_STREAM: u32 = 8;
pub const TUNING_ULTRA_LOW_LATENCY: u32 = 3;
pub const CBR: u32 = 2;
pub const ZERO_REORDER_DELAY: u32 = 1 << 9;
pub const REPEAT_SPS_PPS: u32 = 1 << 12;
pub const CAVLC: u32 = 2;

pub const H264: GUID = GUID::from_u128(0x6bc82762_4e63_4ca4_aa85_1e50f321f6bf);
pub const PRESET_P1: GUID = GUID::from_u128(0xfc0a8d3e_45f8_4cf8_80c7_298871590ebf);
pub const HIGH: GUID = GUID::from_u128(0xe7cbc309_4f7a_4b89_af2a_d537c92be310);
pub const MAIN: GUID = GUID::from_u128(0x60b5c1d4_67fe_4790_94d5_c4726d7b6e6d);
pub const BASELINE: GUID = GUID::from_u128(0x0727bcaa_78c4_4c83_8c2f_ef3dff267c6a);

const fn struct_version(revision: u32) -> u32 {
    API_VERSION | (revision << 16) | (7 << 28)
}

macro_rules! versioned {
    ($ty:ident, $version:expr) => {
        impl $ty {
            pub const VERSION: u32 = $version;

            pub fn new() -> Self {
                // These C structs contain integers, raw pointers, GUIDs and nullable
                // function pointers. The driver requires unused fields to be zero.
                Self {
                    version: Self::VERSION,
                    ..unsafe { std::mem::zeroed() }
                }
            }
        }
    };
}

#[repr(C)]
pub struct Functions {
    version: u32,
    _reserved: u32,
    _before_initialize: [usize; 11],
    pub initialize: Option<ParamsFn<Initialize>>,
    _input_buffers: [usize; 2],
    pub create_bitstream: Option<ParamsFn<CreateBitstream>>,
    pub destroy_bitstream: Option<HandleFn>,
    pub encode: Option<ParamsFn<Picture>>,
    pub lock: Option<ParamsFn<LockBitstream>>,
    pub unlock: Option<HandleFn>,
    _before_map: [usize; 6],
    pub map: Option<ParamsFn<MapResource>>,
    pub unmap: Option<HandleFn>,
    pub destroy: Option<unsafe extern "system" fn(Handle) -> Status>,
    _invalidate_ref_frames: usize,
    pub open: Option<unsafe extern "system" fn(*mut OpenSession, *mut Handle) -> Status>,
    pub register: Option<ParamsFn<RegisterResource>>,
    pub unregister: Option<HandleFn>,
    pub reconfigure: Option<ParamsFn<Reconfigure>>,
    _before_last_error: [usize; 4],
    pub last_error: Option<unsafe extern "system" fn(Handle) -> *const c_char>,
    _set_io_cuda_streams: usize,
    pub preset: Option<unsafe extern "system" fn(Handle, GUID, GUID, u32, *mut Preset) -> Status>,
    _remaining: [usize; 278],
}
versioned!(Functions, struct_version(2));

#[repr(C)]
pub struct OpenSession {
    version: u32,
    pub device_type: u32,
    pub device: Handle,
    _reserved: Handle,
    pub api_version: u32,
    _unused: [u8; 1524],
}
versioned!(OpenSession, struct_version(1));

#[repr(C)]
#[derive(Clone, Copy)]
pub struct RateControl {
    _version: u32,
    pub mode: u32,
    _constant_qp: [u32; 3],
    pub average_bitrate: u32,
    pub max_bitrate: u32,
    pub vbv_size: u32,
    pub vbv_delay: u32,
    pub flags: u32,
    _qp_options: [u8; 50],
    pub lookahead_depth: u16,
    _quality_options: [u8; 8],
    pub multipass: u32,
    _remaining: [u8; 24],
}

#[repr(C, align(8))]
#[derive(Clone, Copy)]
pub struct H264Config {
    pub flags: u32,
    pub level: u32,
    pub idr_period: u32,
    _before_temporal_layers: [u32; 2],
    pub temporal_layers: u32,
    _before_entropy: [u32; 5],
    pub entropy: u32,
    _before_vui: [u32; 6],
    pub vui: H264Vui,
    _ltr: [u32; 2],
    pub chroma_format: u32,
    _remaining: [u8; 1596],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct H264Vui {
    _overscan: [u32; 2],
    pub signal_type_present: u32,
    pub video_format: u32,
    pub full_range: u32,
    pub colour_description_present: u32,
    pub primaries: u32,
    pub transfer: u32,
    pub matrix: u32,
    _remaining: [u32; 19],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    pub version: u32,
    pub profile: GUID,
    pub gop_length: u32,
    pub frame_interval_p: i32,
    _monochrome: u32,
    pub field_mode: u32,
    _mv_precision: u32,
    pub rc: RateControl,
    pub h264: H264Config,
    _remaining: [u8; 1624],
}
versioned!(Config, struct_version(8) | (1 << 31));

#[repr(C)]
pub struct Preset {
    version: u32,
    pub config: Config,
    _remaining: [u8; 1536],
}
versioned!(Preset, struct_version(4) | (1 << 31));

#[repr(C)]
pub struct Initialize {
    version: u32,
    pub codec: GUID,
    pub preset: GUID,
    pub width: u32,
    pub height: u32,
    pub dar_width: u32,
    pub dar_height: u32,
    pub fps_num: u32,
    pub fps_den: u32,
    _async: u32,
    pub enable_ptd: u32,
    _flags_and_private_size: [u32; 2],
    _private_data: Handle,
    pub config: *mut Config,
    pub max_width: u32,
    pub max_height: u32,
    _me_hint_counts: [u32; 8],
    pub tuning: u32,
    pub format: u32,
    _remaining: [u8; 1664],
}
versioned!(Initialize, struct_version(5) | (1 << 31));

#[repr(C)]
pub struct Reconfigure {
    version: u32,
    pub initialize: Initialize,
    _flags: u32,
}
versioned!(Reconfigure, struct_version(1) | (1 << 31));

#[repr(C)]
pub struct CreateBitstream {
    version: u32,
    _obsolete: [u32; 3],
    pub bitstream: Handle,
    _remaining: [u8; 752],
}
versioned!(CreateBitstream, struct_version(1));

#[repr(C)]
pub struct RegisterResource {
    version: u32,
    pub resource_type: u32,
    pub width: u32,
    pub height: u32,
    _pitch_and_subresource: [u32; 2],
    pub resource: Handle,
    pub registered: Handle,
    pub format: u32,
    pub usage: u32,
    _remaining: [u8; 1488],
}
versioned!(RegisterResource, struct_version(4));

#[repr(C)]
pub struct MapResource {
    version: u32,
    _obsolete: [u32; 3],
    pub registered: Handle,
    pub mapped: Handle,
    pub format: u32,
    _remaining: [u8; 1508],
}
versioned!(MapResource, struct_version(4));

#[repr(C)]
pub struct Picture {
    version: u32,
    pub width: u32,
    pub height: u32,
    pub pitch: u32,
    pub flags: u32,
    _frame_idx: u32,
    pub timestamp: u64,
    pub duration: u64,
    pub input: Handle,
    pub output: Handle,
    _completion_event: Handle,
    pub format: u32,
    pub structure: u32,
    _remaining: [u8; 3288],
}
versioned!(Picture, struct_version(6) | (1 << 31));

#[repr(C)]
pub struct LockBitstream {
    version: u32,
    _flags: u32,
    pub bitstream: Handle,
    _slice_offsets: Handle,
    _frame_and_status: [u32; 3],
    pub size: u32,
    pub timestamp: u64,
    _duration: u64,
    pub data: *const u8,
    _remaining: [u8; 1480],
}
versioned!(LockBitstream, struct_version(2));

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{offset_of, size_of};

    #[test]
    fn sdk_12_windows_x64_layout() {
        macro_rules! layout {
            ($ty:ident, $size:literal, $($field:ident = $offset:literal),+ $(,)?) => {
                assert_eq!(size_of::<$ty>(), $size);
                $(assert_eq!(offset_of!($ty, $field), $offset);)+
            };
        }

        layout!(
            Functions,
            2552,
            initialize = 96,
            create_bitstream = 120,
            encode = 136,
            lock = 144,
            destroy = 224,
            open = 240,
            register = 248,
            reconfigure = 264,
            preset = 320
        );
        layout!(OpenSession, 1552, device = 8, api_version = 24);
        layout!(
            RateControl,
            128,
            average_bitrate = 20,
            lookahead_depth = 90,
            multipass = 100
        );
        layout!(
            H264Config,
            1792,
            level = 4,
            idr_period = 8,
            entropy = 44,
            vui = 72
        );
        layout!(Config, 3584, profile = 4, rc = 40, h264 = 168);
        layout!(Preset, 5128, config = 8);
        layout!(
            Initialize,
            1808,
            width = 36,
            enable_ptd = 64,
            config = 88,
            tuning = 136,
            format = 140
        );
        layout!(Reconfigure, 1824, initialize = 8);
        layout!(CreateBitstream, 776, bitstream = 16);
        layout!(
            RegisterResource,
            1536,
            resource = 24,
            registered = 32,
            usage = 44
        );
        layout!(MapResource, 1544, registered = 16, mapped = 24, format = 32);
        layout!(
            Picture,
            3360,
            timestamp = 24,
            input = 40,
            output = 48,
            format = 64
        );
        layout!(
            LockBitstream,
            1544,
            bitstream = 8,
            size = 36,
            timestamp = 40,
            data = 56
        );
    }
}
