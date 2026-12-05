// Protocol shared by the Windows and Linux helpers: settings, stdin commands and the
// 20-byte framed stdout (see header()).
use std::{
    io::{self, BufRead, BufWriter, Write},
    sync::mpsc,
    thread,
};

use anyhow::{Result, ensure};
use serde::Deserialize;

pub(crate) const DEFAULT_FPS: u32 = 60;
pub(crate) const DEFAULT_BITRATE: u32 = 12_000_000;

// The page asks for the highest profile every receiver accepts: Chromium on Linux
// only negotiates up to Main, so High cannot be assumed.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Profile {
    #[default]
    High,
    Main,
    ConstrainedBaseline,
}

impl Profile {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        Ok(serde_json::from_value(serde_json::Value::from(value))?)
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Profile::High => "high",
            Profile::Main => "main",
            Profile::ConstrainedBaseline => "constrained-baseline",
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Settings {
    pub(crate) fps: u32,
    pub(crate) bitrate: u32,
    pub(crate) height: u32,
    pub(crate) profile: Profile,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            fps: DEFAULT_FPS,
            bitrate: DEFAULT_BITRATE,
            height: 0,
            profile: Profile::High,
        }
    }
}

impl Settings {
    pub(crate) fn validate(self) -> Result<Self> {
        ensure!((1..=120).contains(&self.fps), "FPS fora de 1–120");
        ensure!(
            (100_000..=100_000_000).contains(&self.bitrate),
            "bitrate fora de 100 kbps–100 Mbps"
        );
        ensure!(
            self.height == 0 || (64..=4320).contains(&self.height),
            "altura inválida"
        );
        Ok(self)
    }

    pub(crate) fn dimensions(self, (width, height): (u32, u32)) -> (u32, u32) {
        let target = if self.height == 0 {
            height
        } else {
            self.height.min(height)
        };
        (width * target / height & !1, target & !1)
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Command {
    Start {
        monitor: Option<usize>,
        origin: Option<[i32; 2]>,
        window: Option<usize>,
        // A capture device: the Media Foundation symbolic link (Windows) or /dev/videoN (Linux).
        device: Option<String>,
        #[serde(flatten)]
        settings: Settings,
    },
    Keyframe {
        #[serde(default)]
        layer: usize,
    },
    Bitrate {
        bitrate: u32,
        #[serde(default)]
        layer: usize,
    },
    Layers {
        count: usize,
    },
    Fps {
        fps: u32,
    },
    Stop,
}

pub(crate) struct Output<'a> {
    pub(crate) writer: BufWriter<Box<dyn Write + 'a>>,
    pub(crate) stream: bool,
    pub(crate) frames: u64,
}

// All message kinds use the same 20-byte little-endian header. Type 1 carries
// an Annex B access unit and bit 0 of byte 2 marks IDR. Type 2 uses that byte
// for the pause state and carries no payload or dimensions.
// Type 3 has zero flags/dimensions and a UTF-8 JSON payload naming the encoder.
pub(crate) fn header(
    kind: u8,
    layer: usize,
    flag: bool,
    pts: i64,
    (width, height): (u32, u32),
    length: usize,
) -> [u8; 20] {
    let mut header = [0u8; 20];
    header[0] = kind;
    header[1] = layer as u8;
    header[2] = u8::from(flag);
    header[4..12].copy_from_slice(&((pts / 10) as u64).to_le_bytes());
    header[12..14].copy_from_slice(&(width as u16).to_le_bytes());
    header[14..16].copy_from_slice(&(height as u16).to_le_bytes());
    header[16..20].copy_from_slice(&(length as u32).to_le_bytes());
    header
}

pub(crate) fn nal_types(bytes: &[u8]) -> u32 {
    bytes
        .windows(4)
        .filter(|w| w[..3] == [0, 0, 1])
        .fold(0, |mask, w| mask | (1 << (w[3] & 31)))
}

impl Output<'_> {
    pub(crate) fn encoder(&mut self, layer: usize, encoder: &str, profile: Profile, pts: i64) -> Result<()> {
        if self.stream {
            let body = serde_json::to_vec(
                &serde_json::json!({ "encoder": encoder, "avcProfile": profile.name() }),
            )?;
            self.writer
                .write_all(&header(3, layer, false, pts, (0, 0), body.len()))?;
            self.writer.write_all(&body)?;
            self.writer.flush()?;
        }
        Ok(())
    }

    pub(crate) fn pause(&mut self, paused: bool, pts: i64) -> Result<()> {
        eprintln!("Captura {}", if paused { "pausada" } else { "retomada" });
        if self.stream {
            self.writer
                .write_all(&header(2, 0, paused, pts, (0, 0), 0))?;
            self.writer.flush()?;
        }
        Ok(())
    }

    pub(crate) fn write(
        &mut self,
        layer: usize,
        pts: i64,
        (width, height): (u32, u32),
        bytes: &[u8],
    ) -> Result<()> {
        ensure!(
            bytes.starts_with(&[0, 0, 1]) || bytes.starts_with(&[0, 0, 0, 1]),
            "encoder não retornou Annex B"
        );
        let nals = nal_types(bytes);
        let key = nals & (1 << 5) != 0;
        if key {
            const PARAMETER_SETS: u32 = (1 << 7) | (1 << 8);
            ensure!(
                nals & PARAMETER_SETS == PARAMETER_SETS,
                "IDR sem SPS/PPS (NALs: {nals:#x})"
            );
        }
        crate::diag::stage(crate::diag::Stage::Write);
        if self.stream {
            self.writer
                .write_all(&header(1, layer, key, pts, (width, height), bytes.len()))?;
        }
        self.writer.write_all(bytes)?;
        if self.stream {
            self.writer.flush()?;
        }
        if layer == 0 {
            crate::diag::wrote();
        }
        self.frames += u64::from(layer == 0);
        Ok(())
    }
}

pub(crate) fn commands() -> mpsc::Receiver<Command> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<Command>(&line) {
                Ok(command) => {
                    if tx.send(command).is_err() {
                        break;
                    }
                }
                Err(err) => eprintln!("Comando inválido: {err}"),
            }
        }
    });
    rx
}
