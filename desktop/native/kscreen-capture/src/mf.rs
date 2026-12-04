use std::{cell::Cell, mem::ManuallyDrop, ptr, slice};

use anyhow::{Context, Result, ensure};

use crate::protocol::Profile;
use windows::{
    Win32::{
        Foundation::VARIANT_TRUE,
        Graphics::Direct3D11::*,
        Media::MediaFoundation::*,
        System::{
            Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
            Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4},
        },
    },
    core::{GUID, Interface},
};

struct Runtime;

impl Runtime {
    fn new() -> Result<Self> {
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)? };
        Ok(Self)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        let _ = unsafe { MFShutdown() };
    }
}

pub struct Encoder {
    transform: IMFTransform,
    properties: ICodecAPI,
    context: ID3D11DeviceContext,
    staging: ID3D11Texture2D,
    output_info: MFT_OUTPUT_STREAM_INFO,
    output_pending: Cell<bool>,
    parameter_sets: Vec<u8>,
    size: (u32, u32),
    duration: i64,
    _runtime: Runtime,
}

fn variant_u32(value: u32) -> VARIANT {
    variant(VT_UI4, VARIANT_0_0_0 { ulVal: value })
}

fn variant(kind: windows::Win32::System::Variant::VARENUM, value: VARIANT_0_0_0) -> VARIANT {
    VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                vt: kind,
                Anonymous: value,
                ..Default::default()
            }),
        },
    }
}

fn media_type(subtype: &GUID, (width, height): (u32, u32), fps: u32) -> Result<IMFMediaType> {
    let ty = unsafe { MFCreateMediaType()? };
    unsafe {
        ty.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        ty.SetGUID(&MF_MT_SUBTYPE, subtype)?;
        ty.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(width) << 32) | u64::from(height),
        )?;
        ty.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(fps) << 32) | 1)?;
        ty.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1)?;
        ty.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
    }
    Ok(ty)
}

impl Encoder {
    pub fn new(
        device: &ID3D11Device,
        size: (u32, u32),
        fps: u32,
        bitrate: u32,
        profile: Profile,
    ) -> Result<Self> {
        let runtime = Runtime::new()?;
        // This CLSID is the Windows software encoder. Hardware MFTs are not enumerated.
        let transform: IMFTransform =
            unsafe { CoCreateInstance(&CMSH264EncoderMFT, None, CLSCTX_INPROC_SERVER)? };
        let properties: ICodecAPI = transform.cast()?;
        let output = media_type(&MFVideoFormat_H264, size, fps)?;
        let input = media_type(&MFVideoFormat_NV12, size, fps)?;
        let low_latency = variant(
            VT_BOOL,
            VARIANT_0_0_0 {
                boolVal: VARIANT_TRUE,
            },
        );
        unsafe {
            properties.SetValue(&CODECAPI_AVLowLatencyMode, &low_latency)?;
            properties.SetValue(
                &CODECAPI_AVEncCommonRateControlMode,
                &variant_u32(eAVEncCommonRateControlMode_CBR.0 as u32),
            )?;
            properties.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &variant_u32(0))?;
            // Media Foundation takes a byte count for ~200 ms of CBR buffering.
            properties.SetValue(&CODECAPI_AVEncCommonBufferSize, &variant_u32(bitrate / 40))?;
            properties.SetValue(&CODECAPI_AVEncMPVGOPSize, &variant_u32(fps * 30))?;
            output.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
            let profile = match profile {
                Profile::Main => eAVEncH264VProfile_Main,
                _ => eAVEncH264VProfile_High,
            };
            output.SetUINT32(&MF_MT_MPEG2_PROFILE, profile.0 as u32)?;
            transform.SetOutputType(0, &output, 0)?;
            transform.SetInputType(0, &input, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
        }
        let output_info = unsafe { transform.GetOutputStreamInfo(0)? };
        let output_type = unsafe { transform.GetOutputCurrentType(0)? };
        let header_length = unsafe {
            output_type
                .GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER)
                .unwrap_or(0)
        };
        let mut parameter_sets = vec![0; header_length as usize];
        if header_length > 0 {
            unsafe { output_type.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut parameter_sets, None)? };
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: size.0,
            Height: size.1,
            MipLevels: 1,
            ArraySize: 1,
            Format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_NV12,
            SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..Default::default()
        };
        let (context, staging) = unsafe {
            let mut texture = None;
            device.CreateTexture2D(&desc, None, Some(&mut texture))?;
            (
                device.GetImmediateContext()?,
                texture.context("textura NV12 de staging ausente")?,
            )
        };
        Ok(Self {
            transform,
            properties,
            context,
            staging,
            output_info,
            output_pending: Cell::new(false),
            parameter_sets,
            size,
            duration: 10_000_000 / i64::from(fps),
            _runtime: runtime,
        })
    }

    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        unsafe {
            self.properties
                .SetValue(&CODECAPI_AVEncCommonMeanBitRate, &variant_u32(bitrate))?
        };
        Ok(())
    }

    pub fn submit(&self, texture: &ID3D11Texture2D, pts: i64, idr: bool) -> Result<bool> {
        let (width, height) = self.size;
        let rows = height + height / 2;
        let len = width * rows;
        unsafe {
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            let buffer = MFCreateMemoryBuffer(len)?;
            self.context.CopyResource(&self.staging, texture);
            self.context
                .Map(&self.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let copied = (|| -> Result<()> {
                ensure!(
                    mapped.RowPitch >= width && !mapped.pData.is_null(),
                    "staging NV12 inválido"
                );
                let mut dest = ptr::null_mut();
                buffer.Lock(&mut dest, None, None)?;
                for row in 0..rows as usize {
                    ptr::copy_nonoverlapping(
                        mapped
                            .pData
                            .cast::<u8>()
                            .add(row * mapped.RowPitch as usize),
                        dest.add(row * width as usize),
                        width as usize,
                    );
                }
                buffer.Unlock()?;
                buffer.SetCurrentLength(len)?;
                Ok(())
            })();
            self.context.Unmap(&self.staging, 0);
            copied?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(pts)?;
            sample.SetSampleDuration(self.duration)?;
            if idr {
                self.properties
                    .SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &variant_u32(1))?;
            }
            match self.transform.ProcessInput(0, &sample, 0) {
                Ok(()) => {
                    self.output_pending.set(true);
                    Ok(true)
                }
                Err(err) if err.code() == MF_E_NOTACCEPTING => {
                    self.output_pending.set(true);
                    Ok(false)
                }
                Err(err) => Err(err.into()),
            }
        }
    }

    pub fn drain(&self) -> Result<()> {
        unsafe {
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)?;
            self.transform
                .ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0)?;
        }
        Ok(())
    }

    pub fn output(&self, mut write: impl FnMut(i64, &[u8]) -> Result<()>) -> Result<bool> {
        if !self.output_pending.get() {
            return Ok(true);
        }
        loop {
            unsafe {
                let sample = if self.output_info.dwFlags
                    & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32
                    != 0
                {
                    None
                } else {
                    let sample = MFCreateSample()?;
                    let buffer = MFCreateAlignedMemoryBuffer(
                        self.output_info.cbSize,
                        self.output_info.cbAlignment.saturating_sub(1),
                    )?;
                    sample.AddBuffer(&buffer)?;
                    Some(sample)
                };
                let mut buffer = MFT_OUTPUT_DATA_BUFFER {
                    pSample: ManuallyDrop::new(sample),
                    ..Default::default()
                };
                let result = self
                    .transform
                    .ProcessOutput(0, slice::from_mut(&mut buffer), &mut 0);
                drop(ManuallyDrop::take(&mut buffer.pEvents));
                let sample = ManuallyDrop::take(&mut buffer.pSample);
                match result {
                    Ok(()) => {}
                    Err(err) if err.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => {
                        self.output_pending.set(false);
                        return Ok(true);
                    }
                    Err(err) => return Err(err.into()),
                }
                let sample = sample.context("Media Foundation retornou saída sem amostra")?;
                let pts = sample.GetSampleTime()?;
                let bytes = sample.ConvertToContiguousBuffer()?;
                let mut native = ptr::null_mut();
                let mut length = 0;
                bytes.Lock(&mut native, None, Some(&mut length))?;
                let result = if native.is_null() || length == 0 {
                    Ok(())
                } else {
                    let payload = slice::from_raw_parts(native, length as usize);
                    let mask = crate::protocol::nal_types(payload);
                    const SPS_PPS: u32 = (1 << 7) | (1 << 8);
                    if mask & (1 << 5) != 0 && mask & SPS_PPS != SPS_PPS {
                        let mut with_headers = self.parameter_sets.clone();
                        with_headers.extend_from_slice(payload);
                        write(pts, &with_headers)
                    } else {
                        write(pts, payload)
                    }
                };
                let unlock = bytes.Unlock();
                result?;
                unlock?;
            }
        }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = unsafe {
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0)
        };
    }
}
