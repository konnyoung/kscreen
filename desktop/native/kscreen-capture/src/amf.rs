use std::{ffi::c_void, ptr, slice};

use anyhow::{Result, bail, ensure};
use windows::{
    Win32::{
        Foundation::{FreeLibrary, HMODULE},
        Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D},
        System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
    },
    core::{GUID, Interface, s, w},
};

use crate::protocol::Profile;

// x64 C ABI from the AMD AMF SDK (Factory.h, Context.h, Component.h, Buffer.h,
// Variant.h). Unused vtable slots retain their exact SDK positions.
type Raw = *mut c_void;
type Call = unsafe extern "system" fn(Raw) -> i32;
const AMF_OK: i32 = 0;
const AMF_EOF: i32 = 23;
const AMF_REPEAT: i32 = 24;
const AMF_INPUT_FULL: i32 = 25;
const AMF_DX11_0: i32 = 110;
const AMF_SURFACE_NV12: i32 = 1;
const AMF_MEMORY_HOST: i32 = 1;
const AMF_BUFFER_ID: GUID = GUID::from_u128(0xb04b7248_b6f0_4321_b691_baa4740f9fcb);

#[repr(C)]
struct Variant {
    kind: i32,
    value: [u64; 2],
}

impl Variant {
    fn integer(value: i64) -> Self {
        Self {
            kind: 2,
            value: [value as u64, 0],
        }
    }

    fn boolean(value: bool) -> Self {
        Self {
            kind: 1,
            value: [u64::from(value), 0],
        }
    }

    fn rate(fps: u32) -> Self {
        Self {
            kind: 7,
            value: [(1 << 32) | u64::from(fps), 0],
        }
    }
}

fn check(operation: &str, code: i32) -> Result<()> {
    ensure!(code == AMF_OK, "AMF {operation}: resultado {code}");
    Ok(())
}

unsafe fn vtable<T>(object: Raw) -> &'static T {
    // The runtime owns the vtable and the encoder keeps its DLL loaded.
    unsafe { &**object.cast::<*const T>() }
}

#[repr(C)]
struct Properties {
    _acquire: usize,
    release: Call,
    query: unsafe extern "system" fn(Raw, *const GUID, *mut Raw) -> i32,
    set: unsafe extern "system" fn(Raw, *const u16, Variant) -> i32,
    _unused: [usize; 9],
}

#[repr(C)]
struct Factory {
    context: unsafe extern "system" fn(Raw, *mut Raw) -> i32,
    component: unsafe extern "system" fn(Raw, Raw, *const u16, *mut Raw) -> i32,
}

#[repr(C)]
struct Context {
    _properties: Properties,
    terminate: Call,
    _dx9: [usize; 4],
    init_dx11: unsafe extern "system" fn(Raw, Raw, i32) -> i32,
    _unused: [usize; 30],
    wrap_dx11: unsafe extern "system" fn(Raw, Raw, *mut Raw, Raw) -> i32,
}

#[repr(C)]
struct Component {
    _properties: Properties,
    _property_info: [usize; 4],
    init: unsafe extern "system" fn(Raw, i32, i32, i32) -> i32,
    _reinit: usize,
    terminate: Call,
    drain: Call,
    _flush: usize,
    submit: unsafe extern "system" fn(Raw, Raw) -> i32,
    output: unsafe extern "system" fn(Raw, *mut Raw) -> i32,
}

#[repr(C)]
struct Data {
    _properties: Properties,
    memory_type: unsafe extern "system" fn(Raw) -> i32,
    _unused: [usize; 5],
    set_pts: unsafe extern "system" fn(Raw, i64),
    get_pts: unsafe extern "system" fn(Raw) -> i64,
}

#[repr(C)]
struct Buffer {
    _data: Data,
    _unused: [usize; 3],
    size: unsafe extern "system" fn(Raw) -> usize,
    native: unsafe extern "system" fn(Raw) -> Raw,
}

struct Object(Raw);

impl Object {
    fn new(raw: Raw) -> Result<Self> {
        ensure!(!raw.is_null(), "AMF retornou um objeto nulo");
        Ok(Self(raw))
    }

    fn set(&self, name: &str, value: Variant) -> Result<()> {
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        check(name, unsafe {
            (vtable::<Properties>(self.0).set)(self.0, wide.as_ptr(), value)
        })
    }
}

impl Drop for Object {
    fn drop(&mut self) {
        unsafe { (vtable::<Properties>(self.0).release)(self.0) };
    }
}

struct Library(HMODULE);

impl Drop for Library {
    fn drop(&mut self) {
        let _ = unsafe { FreeLibrary(self.0) };
    }
}

pub struct Runtime {
    context: Object,
    factory: Raw,
    _library: Library,
}

impl Runtime {
    pub fn new(device: &ID3D11Device) -> Result<Self> {
        let library = Library(unsafe {
            LoadLibraryExW(w!("amfrt64.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)?
        });
        let mut factory = ptr::null_mut();
        let mut context = ptr::null_mut();
        unsafe {
            let query_version: unsafe extern "C" fn(*mut u64) -> i32 = std::mem::transmute(
                GetProcAddress(library.0, s!("AMFQueryVersion"))
                    .ok_or_else(|| anyhow::anyhow!("AMFQueryVersion ausente"))?,
            );
            let init: unsafe extern "C" fn(u64, *mut Raw) -> i32 = std::mem::transmute(
                GetProcAddress(library.0, s!("AMFInit"))
                    .ok_or_else(|| anyhow::anyhow!("AMFInit ausente"))?,
            );
            let mut version = 0;
            check("QueryVersion", query_version(&mut version))?;
            check("Init", init(version, &mut factory))?;
            ensure!(!factory.is_null(), "AMF retornou factory nula");
            check(
                "CreateContext",
                (vtable::<Factory>(factory).context)(factory, &mut context),
            )?;
            let runtime = Self {
                context: Object::new(context)?,
                factory,
                _library: library,
            };
            check(
                "InitDX11",
                (vtable::<Context>(context).init_dx11)(context, device.as_raw(), AMF_DX11_0),
            )?;
            Ok(runtime)
        }
    }

    pub fn encoder(
        &self,
        width: u32,
        height: u32,
        fps: u32,
        bitrate: u32,
        level: u32,
        profile: Profile,
    ) -> Result<Encoder<'_>> {
        let mut component = ptr::null_mut();
        unsafe {
            check(
                "CreateComponent",
                (vtable::<Factory>(self.factory).component)(
                    self.factory,
                    self.context.0,
                    w!("AMFVideoEncoderVCE_AVC").as_ptr(),
                    &mut component,
                ),
            )?;
        }
        let encoder = Encoder {
            component: Object::new(component)?,
            runtime: self,
        };
        for (name, value) in [
            ("Usage", 1), // ultra low latency
            (
                "Profile",
                match profile {
                    Profile::High => 100,
                    Profile::Main => 77,
                    Profile::ConstrainedBaseline => 256,
                },
            ),
            ("RateControlMethod", 1), // CBR
            ("QualityPreset", 1), // speed
            ("BPicturesPattern", 0),
            ("IDRPeriod", 0), // IDRs are requested explicitly.
            ("ProfileLevel", i64::from(level)),
            ("VBVBufferSize", i64::from(bitrate / 5)),
        ] {
            encoder.component.set(name, Variant::integer(value))?;
        }
        encoder
            .component
            .set("LowLatencyInternal", Variant::boolean(true))?;
        encoder.component.set("FrameRate", Variant::rate(fps))?;
        encoder.set_bitrate(bitrate)?;
        unsafe {
            check(
                "Component.Init",
                (vtable::<Component>(component).init)(
                    component,
                    AMF_SURFACE_NV12,
                    width as i32,
                    height as i32,
                ),
            )?;
        }
        Ok(encoder)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe { (vtable::<Context>(self.context.0).terminate)(self.context.0) };
    }
}

pub struct Encoder<'a> {
    component: Object,
    runtime: &'a Runtime,
}

impl Encoder<'_> {
    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        self.component
            .set("TargetBitrate", Variant::integer(i64::from(bitrate)))
    }

    pub fn submit(&self, texture: &ID3D11Texture2D, pts: i64, idr: bool) -> Result<bool> {
        let mut surface = ptr::null_mut();
        let context = self.runtime.context.0;
        unsafe {
            check(
                "CreateSurfaceFromDX11Native",
                (vtable::<Context>(context).wrap_dx11)(
                    context,
                    texture.as_raw(),
                    &mut surface,
                    ptr::null_mut(),
                ),
            )?;
        }
        let surface = Object::new(surface)?;
        if idr {
            surface.set("ForcePictureType", Variant::integer(2))?;
        }
        // Set on every input so AMF's periodic IDRs also contain both parameter sets.
        surface.set("InsertSPS", Variant::boolean(true))?;
        surface.set("InsertPPS", Variant::boolean(true))?;
        let component = self.component.0;
        unsafe {
            (vtable::<Data>(surface.0).set_pts)(surface.0, pts);
            match (vtable::<Component>(component).submit)(component, surface.0) {
                AMF_OK => Ok(true),
                AMF_INPUT_FULL => Ok(false),
                code => bail!("AMF SubmitInput: resultado {code}"),
            }
        }
    }

    pub fn drain(&self) -> Result<()> {
        let component = self.component.0;
        check("Drain", unsafe {
            (vtable::<Component>(component).drain)(component)
        })
    }

    pub fn output(&self, mut write: impl FnMut(i64, &[u8]) -> Result<()>) -> Result<bool> {
        let component = self.component.0;
        loop {
            let mut data = ptr::null_mut();
            match unsafe { (vtable::<Component>(component).output)(component, &mut data) } {
                AMF_EOF => return Ok(true),
                AMF_REPEAT => return Ok(false),
                code => check("QueryOutput", code)?,
            }
            let data = Object::new(data)?;
            let mut buffer = ptr::null_mut();
            unsafe {
                check(
                    "QueryInterface(AMFBuffer)",
                    (vtable::<Properties>(data.0).query)(data.0, &AMF_BUFFER_ID, &mut buffer),
                )?;
                let buffer = Object::new(buffer)?;
                let v = vtable::<Buffer>(buffer.0);
                ensure!(
                    (v._data.memory_type)(buffer.0) == AMF_MEMORY_HOST,
                    "AMF retornou buffer fora da CPU"
                );
                let size = (v.size)(buffer.0);
                let native = (v.native)(buffer.0);
                ensure!(
                    !native.is_null() && (1..=16 * 1024 * 1024).contains(&size),
                    "buffer AMF inválido"
                );
                let pts = (v._data.get_pts)(buffer.0);
                write(pts, slice::from_raw_parts(native.cast(), size))?;
            }
        }
    }
}

impl Drop for Encoder<'_> {
    fn drop(&mut self) {
        let component = self.component.0;
        unsafe { (vtable::<Component>(component).terminate)(component) };
    }
}
