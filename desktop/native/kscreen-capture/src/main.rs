#![cfg(all(windows, target_arch = "x86_64"))]

mod amf;
mod capture;
mod mf;

use std::{
    env,
    fs::File,
    io::{self, BufRead, BufWriter, Write},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use capture::{Capture, Converter, Source};
use serde::Deserialize;
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::{
    System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext},
};

const DEFAULT_FPS: u32 = 60;
const DEFAULT_BITRATE: u32 = 12_000_000;

#[derive(Clone, Copy, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    fps: u32,
    bitrate: u32,
    height: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            fps: DEFAULT_FPS,
            bitrate: DEFAULT_BITRATE,
            height: 0,
        }
    }
}

impl Settings {
    fn validate(self) -> Result<Self> {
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

    fn dimensions(self, (width, height): (u32, u32)) -> (u32, u32) {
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
enum Command {
    Start {
        monitor: Option<usize>,
        origin: Option<[i32; 2]>,
        window: Option<usize>,
        #[serde(flatten)]
        settings: Settings,
    },
    Keyframe,
    Bitrate {
        bitrate: u32,
    },
    Fps {
        fps: u32,
    },
    Stop,
}

struct Output<'a> {
    writer: BufWriter<Box<dyn Write + 'a>>,
    stream: bool,
    frames: u64,
}

// All message kinds use the same 20-byte little-endian header. Type 1 carries
// an Annex B access unit and bit 0 of byte 2 marks IDR. Type 2 uses that byte
// for the pause state and carries no payload or dimensions.
// Type 3 has zero flags/dimensions and a UTF-8 JSON payload naming the encoder.
fn header(kind: u8, flag: bool, pts: i64, (width, height): (u32, u32), length: usize) -> [u8; 20] {
    let mut header = [0u8; 20];
    header[0] = kind;
    header[2] = u8::from(flag);
    header[4..12].copy_from_slice(&((pts / 10) as u64).to_le_bytes());
    header[12..14].copy_from_slice(&(width as u16).to_le_bytes());
    header[14..16].copy_from_slice(&(height as u16).to_le_bytes());
    header[16..20].copy_from_slice(&(length as u32).to_le_bytes());
    header
}

fn nal_types(bytes: &[u8]) -> u32 {
    bytes
        .windows(4)
        .filter(|w| w[..3] == [0, 0, 1])
        .fold(0, |mask, w| mask | (1 << (w[3] & 31)))
}

impl Output<'_> {
    fn encoder(&mut self, encoder: &str, pts: i64) -> Result<()> {
        if self.stream {
            let body = serde_json::to_vec(&serde_json::json!({ "encoder": encoder }))?;
            self.writer
                .write_all(&header(3, false, pts, (0, 0), body.len()))?;
            self.writer.write_all(&body)?;
            self.writer.flush()?;
        }
        Ok(())
    }

    fn pause(&mut self, paused: bool, pts: i64) -> Result<()> {
        eprintln!("Captura {}", if paused { "pausada" } else { "retomada" });
        if self.stream {
            self.writer.write_all(&header(2, paused, pts, (0, 0), 0))?;
            self.writer.flush()?;
        }
        Ok(())
    }

    fn write(&mut self, pts: i64, (width, height): (u32, u32), bytes: &[u8]) -> Result<()> {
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
        if self.stream {
            self.writer
                .write_all(&header(1, key, pts, (width, height), bytes.len()))?;
        }
        self.writer.write_all(bytes)?;
        if self.stream {
            self.writer.flush()?;
        }
        self.frames += 1;
        Ok(())
    }
}

enum Encoder<'a> {
    Amf(amf::Encoder<'a>),
    Software(mf::Encoder),
}

impl<'a> Encoder<'a> {
    fn new(
        amf: Option<&'a amf::Runtime>,
        device: &ID3D11Device,
        (width, height): (u32, u32),
        fps: u32,
        bitrate: u32,
    ) -> Result<Self> {
        if let Some(runtime) = amf {
            match runtime.encoder(width, height, fps, bitrate) {
                Ok(encoder) => return Ok(Self::Amf(encoder)),
                Err(err) => eprintln!("AMF recusou o formato, tentando Media Foundation: {err:#}"),
            }
        }
        Ok(Self::Software(
            mf::Encoder::new(device, (width, height), fps, bitrate).context("Media Foundation")?,
        ))
    }

    fn id(&self) -> &'static str {
        match self {
            Self::Amf(_) => "amf",
            Self::Software(_) => "software",
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Amf(_) => "AMF",
            Self::Software(_) => "Media Foundation (CPU)",
        }
    }

    fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        match self {
            Self::Amf(encoder) => encoder.set_bitrate(bitrate),
            Self::Software(encoder) => encoder.set_bitrate(bitrate),
        }
    }

    fn submit(&self, texture: &ID3D11Texture2D, pts: i64, idr: bool) -> Result<bool> {
        match self {
            Self::Amf(encoder) => encoder.submit(texture, pts, idr),
            Self::Software(encoder) => encoder.submit(texture, pts, idr),
        }
    }

    fn drain(&self) -> Result<()> {
        match self {
            Self::Amf(encoder) => encoder.drain(),
            Self::Software(encoder) => encoder.drain(),
        }
    }

    fn output(&self, write: impl FnMut(i64, &[u8]) -> Result<()>) -> Result<bool> {
        match self {
            Self::Amf(encoder) => encoder.output(write),
            Self::Software(encoder) => encoder.output(write),
        }
    }
}

struct Pipeline<'a> {
    input: (u32, u32),
    size: (u32, u32),
    target_height: u32,
    fps: u32,
    bitrate: u32,
    converter: Converter,
    encoder: Encoder<'a>,
}

fn commands() -> mpsc::Receiver<Command> {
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

fn record(
    source: Source,
    software: bool,
    mut settings: Settings,
    seconds: Option<u64>,
    commands: Option<&mpsc::Receiver<Command>>,
    output: &mut Output<'_>,
) -> Result<()> {
    let mut capture = Capture::new(source).context("WGC")?;
    let amf = if capture.amd && !software {
        match amf::Runtime::new(&capture.device) {
            Ok(runtime) => Some(runtime),
            Err(err) => {
                eprintln!("AMF indisponível, tentando Media Foundation: {err:#}");
                None
            }
        }
    } else {
        None
    };
    let mut pipeline: Option<Pipeline<'_>> = None;
    let mut current_frame = None;
    let mut needs_idr = true;
    let mut requested_idr = None;
    let start = Instant::now();
    let mut next = start;
    let deadline = seconds.map(|s| start + Duration::from_secs(s));
    let mut command = None;
    let mut paused = false;
    let mut awaiting_frame_since = start;
    let mut observed_size = capture.size();
    let mut size_changed_at = start;

    loop {
        if let Some(command) = command.take() {
            match command {
                Command::Stop => break,
                Command::Keyframe => {
                    needs_idr = true;
                    requested_idr = Some(Instant::now());
                }
                Command::Bitrate { bitrate } => {
                    settings.bitrate = Settings {
                        bitrate,
                        ..settings
                    }
                    .validate()?
                    .bitrate;
                }
                Command::Fps { fps } => {
                    settings.fps = Settings { fps, ..settings }.validate()?.fps;
                }
                Command::Start {
                    settings: updated, ..
                } => {
                    // A repeated start updates encoding settings on the open source.
                    settings = updated.validate()?;
                }
            }
        }
        let now = Instant::now();
        if deadline.is_some_and(|deadline| now >= deadline) {
            break;
        }
        if let Some(p) = &pipeline {
            p.encoder
                .output(|pts, bytes| output.write(pts, p.size, bytes))?;
        }
        if now >= next {
            let period = Duration::from_secs_f64(1.0 / f64::from(settings.fps));
            next += period;
            if next <= now {
                next = now + period;
            }
            let is_paused = capture.paused()?;
            if is_paused != paused {
                paused = is_paused;
                output.pause(paused, now.duration_since(start).as_micros() as i64 * 10)?;
                current_frame = None;
                if paused {
                    drop(pipeline.take());
                } else {
                    capture.reset_pool()?;
                    awaiting_frame_since = now;
                }
            }
            if !paused {
                if current_frame.is_some() {
                    awaiting_frame_since = now;
                }
                capture.latest(&mut current_frame)?;
            }
            let source = capture.size();
            if source != observed_size {
                observed_size = source;
                size_changed_at = now;
            }
            if let Some(frame) = current_frame.as_ref() {
                let size = settings.dimensions(source);
                if size.0 < 2 || size.1 < 2 {
                    continue;
                }
                let settled = !capture.is_window()
                    || now.duration_since(size_changed_at) >= Duration::from_millis(500);
                if pipeline.as_ref().is_none_or(|p| {
                    p.fps != settings.fps
                        || p.target_height != settings.height
                        || (settled && p.size != size)
                }) {
                    // Retire the old sequence before emitting the new SPS/PPS on an IDR.
                    drop(pipeline.take());
                    let converter = Converter::new(&capture.device, source, size, settings.fps)
                        .context("VideoProcessor")?;
                    let encoder = Encoder::new(
                        amf.as_ref(),
                        &capture.device,
                        size,
                        settings.fps,
                        settings.bitrate,
                    )?;
                    eprintln!(
                        "WGC + {}: {}×{} a {} fps",
                        encoder.name(),
                        size.0,
                        size.1,
                        settings.fps
                    );
                    output.encoder(
                        encoder.id(),
                        now.duration_since(start).as_micros() as i64 * 10,
                    )?;
                    pipeline = Some(Pipeline {
                        input: source,
                        size,
                        target_height: settings.height,
                        fps: settings.fps,
                        bitrate: settings.bitrate,
                        converter,
                        encoder,
                    });
                    needs_idr = true;
                }
                let p = pipeline.as_mut().unwrap();
                if p.input != source {
                    p.converter = Converter::new(&capture.device, source, p.size, p.fps)
                        .context("VideoProcessor")?;
                    p.input = source;
                }
                if p.bitrate != settings.bitrate {
                    p.encoder.set_bitrate(settings.bitrate)?;
                    p.bitrate = settings.bitrate;
                }
                let texture = p.converter.nv12(frame).context("BGRA → NV12")?;
                let pts = now.duration_since(start).as_micros() as i64 * 10;
                if p.encoder.submit(&texture, pts, needs_idr)? {
                    needs_idr = false;
                    if let Some(requested) = requested_idr.take() {
                        eprintln!(
                            "IDR enviado ao encoder após {:.2} ms (PTS {} µs)",
                            requested.elapsed().as_secs_f64() * 1000.0,
                            pts / 10
                        );
                    }
                }
            } else if !paused && awaiting_frame_since.elapsed() > Duration::from_secs(5) {
                bail!("WGC não entregou nenhum quadro");
            }
        }
        let until = next.saturating_duration_since(Instant::now());
        let delay = until.min(Duration::from_millis(2));
        if let Some(rx) = commands {
            match rx.recv_timeout(delay) {
                Ok(value) => command = Some(value),
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
                Err(RecvTimeoutError::Timeout) => {}
            }
        } else {
            thread::sleep(delay);
        }
    }
    if let Some(p) = pipeline {
        p.encoder.drain()?;
        let until = Instant::now() + Duration::from_secs(1);
        while !p
            .encoder
            .output(|pts, bytes| output.write(pts, p.size, bytes))?
        {
            ensure!(Instant::now() < until, "encoder não terminou o drain");
            thread::sleep(Duration::from_millis(1));
        }
    }
    output.writer.flush()?;
    ensure!(output.frames > 0, "nenhum quadro codificado");
    eprintln!(
        "{} quadros em {:.2} s",
        output.frames,
        start.elapsed().as_secs_f64()
    );
    Ok(())
}

struct WinRt;

impl WinRt {
    fn new() -> Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        Ok(Self)
    }
}

impl Drop for WinRt {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn run() -> Result<()> {
    let mut args = env::args().skip(1);
    let mut out = None;
    let mut seconds = None;
    let mut monitor = None;
    let mut window = None;
    let mut software = false;
    let mut settings = Settings::default();
    while let Some(arg) = args.next() {
        if arg == "--help" {
            eprintln!(
                "kscreen-capture [--out arquivo.h264 --seconds N [--monitor N | --window HWND] [--software] [--fps N] [--height N] [--bitrate BPS]]"
            );
            return Ok(());
        }
        if arg == "--software" {
            software = true;
            continue;
        }
        let value = args
            .next()
            .with_context(|| format!("falta valor para {arg}"))?;
        match arg.as_str() {
            "--out" => out = Some(value),
            "--seconds" => seconds = Some(value.parse::<u64>()?),
            "--monitor" => monitor = Some(value.parse()?),
            "--window" => window = Some(value.parse()?),
            "--fps" => settings.fps = value.parse()?,
            "--height" => settings.height = value.parse()?,
            "--bitrate" => settings.bitrate = value.parse()?,
            _ => bail!("opção desconhecida: {arg}"),
        }
    }
    ensure!(
        monitor.is_none() || window.is_none(),
        "--monitor e --window são exclusivos"
    );
    let default_source = window.map_or(Source::Index(monitor.unwrap_or(0)), Source::Window);
    // Electron sends physical desktop coordinates for its monitor selection.
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let _winrt = WinRt::new()?;
    if let Some(path) = out {
        let seconds = seconds.context("--out exige --seconds")?;
        ensure!((1..=86_400).contains(&seconds), "--seconds fora de 1–86400");
        let settings = settings.validate()?;
        let file = File::create(path)?;
        let mut output = Output {
            writer: BufWriter::new(Box::new(file)),
            stream: false,
            frames: 0,
        };
        record(
            default_source,
            software,
            settings,
            Some(seconds),
            None,
            &mut output,
        )
    } else {
        ensure!(seconds.is_none(), "--seconds exige --out");
        let rx = commands();
        match rx.recv() {
            Ok(Command::Start {
                monitor: index,
                origin,
                window,
                settings,
            }) => {
                let target = match (index, origin, window) {
                    (None, None, None) => default_source,
                    (Some(index), None, None) => Source::Index(index),
                    (None, Some([x, y]), None) => Source::Origin(x, y),
                    (None, None, Some(window)) => Source::Window(window),
                    _ => bail!("start aceita apenas uma fonte"),
                };
                let mut output = Output {
                    writer: BufWriter::new(Box::new(io::stdout().lock())),
                    stream: true,
                    frames: 0,
                };
                record(
                    target,
                    software,
                    settings.validate()?,
                    None,
                    Some(&rx),
                    &mut output,
                )
            }
            Ok(Command::Stop) | Err(_) => Ok(()),
            _ => bail!("primeiro comando precisa ser start"),
        }
    }
}

fn main() -> Result<()> {
    run()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_command_and_nv12_scaling() {
        let command = serde_json::from_str::<Command>(
            r#"{"type":"start","window":1234,"height":720,"fps":30}"#,
        )
        .unwrap();
        let Command::Start {
            monitor: None,
            origin: None,
            window: Some(1234),
            settings,
        } = command
        else {
            panic!("start de janela inválido");
        };
        assert_eq!(
            settings.validate().unwrap().dimensions((1001, 801)),
            (898, 720)
        );
        assert_eq!(settings.fps, 30);
        assert_eq!(settings.bitrate, DEFAULT_BITRATE);
    }

    #[test]
    fn stream_pause_and_idr_headers() {
        let idr = [
            0, 0, 0, 1, 0x67, 0xff, 0, 0, 1, 0x68, 0xff, 0, 0, 1, 0x65, 0xff,
        ];
        let mut bytes = Vec::new();
        {
            let mut output = Output {
                writer: BufWriter::new(Box::new(&mut bytes)),
                stream: true,
                frames: 0,
            };
            output.pause(true, 1000).unwrap();
            output.pause(false, 2000).unwrap();
            output.write(3000, (1720, 720), &idr).unwrap();
            assert!(
                output
                    .write(4000, (1720, 720), &[0, 0, 1, 0x65, 0xff])
                    .is_err()
            );
            assert_eq!(output.frames, 1);
        }
        assert_eq!(
            &bytes[0..20],
            &[2, 0, 1, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        );
        assert_eq!(&bytes[20..32], &[2, 0, 0, 0, 200, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(
            &bytes[40..60],
            &[
                1, 0, 1, 0, 44, 1, 0, 0, 0, 0, 0, 0, 184, 6, 208, 2, 16, 0, 0, 0
            ]
        );
        assert_eq!(&bytes[60..], &idr);
    }
}
