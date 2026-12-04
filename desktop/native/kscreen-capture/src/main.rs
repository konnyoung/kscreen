#![cfg(all(windows, target_arch = "x86_64"))]

mod amf;
mod capture;
mod mf;
mod nvenc;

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Profile {
    High,
    ConstrainedBaseline,
}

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

struct Output<'a> {
    writer: BufWriter<Box<dyn Write + 'a>>,
    stream: bool,
    frames: u64,
}

// All message kinds use the same 20-byte little-endian header. Type 1 carries
// an Annex B access unit and bit 0 of byte 2 marks IDR. Type 2 uses that byte
// for the pause state and carries no payload or dimensions.
// Type 3 has zero flags/dimensions and a UTF-8 JSON payload naming the encoder.
fn header(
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

fn nal_types(bytes: &[u8]) -> u32 {
    bytes
        .windows(4)
        .filter(|w| w[..3] == [0, 0, 1])
        .fold(0, |mask, w| mask | (1 << (w[3] & 31)))
}

impl Output<'_> {
    fn encoder(&mut self, layer: usize, encoder: &str, profile: Profile, pts: i64) -> Result<()> {
        if self.stream {
            let avc_profile = match profile {
                Profile::High => "high",
                Profile::ConstrainedBaseline => "constrained-baseline",
            };
            let body = serde_json::to_vec(
                &serde_json::json!({ "encoder": encoder, "avcProfile": avc_profile }),
            )?;
            self.writer
                .write_all(&header(3, layer, false, pts, (0, 0), body.len()))?;
            self.writer.write_all(&body)?;
            self.writer.flush()?;
        }
        Ok(())
    }

    fn pause(&mut self, paused: bool, pts: i64) -> Result<()> {
        eprintln!("Captura {}", if paused { "pausada" } else { "retomada" });
        if self.stream {
            self.writer
                .write_all(&header(2, 0, paused, pts, (0, 0), 0))?;
            self.writer.flush()?;
        }
        Ok(())
    }

    fn write(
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
        if self.stream {
            self.writer
                .write_all(&header(1, layer, key, pts, (width, height), bytes.len()))?;
        }
        self.writer.write_all(bytes)?;
        if self.stream {
            self.writer.flush()?;
        }
        self.frames += u64::from(layer == 0);
        Ok(())
    }
}

enum Hardware {
    Nvenc(nvenc::Runtime),
    Amf(amf::Runtime),
}

impl Hardware {
    fn open(capture: &Capture, software: bool) -> Option<Self> {
        if software {
            return None;
        }
        // The encoding device must own the texture written by the video processor.
        let (name, result) = match capture.vendor_id {
            0x10de => (
                "NVENC",
                nvenc::Runtime::new(&capture.device).map(Self::Nvenc),
            ),
            0x1002 => ("AMF", amf::Runtime::new(&capture.device).map(Self::Amf)),
            _ => return None,
        };
        match result {
            Ok(runtime) => Some(runtime),
            Err(err) => {
                eprintln!("{name} indisponível, tentando Media Foundation: {err:#}");
                None
            }
        }
    }

    fn encoder(
        &self,
        size: (u32, u32),
        fps: u32,
        bitrate: u32,
        level: u32,
        profile: Profile,
    ) -> Result<Encoder<'_>> {
        match self {
            Self::Nvenc(runtime) => Ok(Encoder::Nvenc(Box::new(
                runtime
                    .encoder(size, fps, bitrate, level, profile)
                    .context("NVENC")?,
            ))),
            Self::Amf(runtime) => Ok(Encoder::Amf(
                runtime
                    .encoder(size.0, size.1, fps, bitrate, level, profile)
                    .context("AMF")?,
            )),
        }
    }
}

enum Encoder<'a> {
    Nvenc(Box<nvenc::Encoder<'a>>),
    Amf(amf::Encoder<'a>),
    Software(mf::Encoder),
}

impl<'a> Encoder<'a> {
    fn new(
        hardware: Option<&'a Hardware>,
        device: &ID3D11Device,
        size: (u32, u32),
        fps: u32,
        bitrate: u32,
        profile: Profile,
    ) -> Result<Self> {
        if let Some(hardware) = hardware {
            match hardware.encoder(size, fps, bitrate, 52, profile) {
                Ok(encoder) => return Ok(encoder),
                Err(err) if profile == Profile::ConstrainedBaseline => return Err(err),
                Err(err) => eprintln!(
                    "Encoder de placa recusou o formato, tentando Media Foundation: {err:#}"
                ),
            }
        }
        ensure!(
            profile == Profile::High,
            "Simulcast requer encoder de placa"
        );
        Ok(Self::Software(
            mf::Encoder::new(device, size, fps, bitrate).context("Media Foundation")?,
        ))
    }

    fn id(&self) -> &'static str {
        match self {
            Self::Nvenc(_) => "nvenc",
            Self::Amf(_) => "amf",
            Self::Software(_) => "software",
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Nvenc(_) => "NVENC",
            Self::Amf(_) => "AMF",
            Self::Software(_) => "Media Foundation (CPU)",
        }
    }

    fn reusable_texture(&self) -> Option<&ID3D11Texture2D> {
        match self {
            Self::Nvenc(encoder) => encoder.texture(),
            Self::Amf(_) | Self::Software(_) => None,
        }
    }

    fn set_bitrate(&mut self, bitrate: u32) -> Result<()> {
        match self {
            Self::Nvenc(encoder) => encoder.set_bitrate(bitrate),
            Self::Amf(encoder) => encoder.set_bitrate(bitrate),
            Self::Software(encoder) => encoder.set_bitrate(bitrate),
        }
    }

    fn submit(&mut self, texture: &ID3D11Texture2D, pts: i64, idr: bool) -> Result<bool> {
        match self {
            Self::Nvenc(encoder) => encoder.submit(texture, pts, idr),
            Self::Amf(encoder) => encoder.submit(texture, pts, idr),
            Self::Software(encoder) => encoder.submit(texture, pts, idr),
        }
    }

    fn drain(&mut self) -> Result<()> {
        match self {
            Self::Nvenc(encoder) => encoder.drain(),
            Self::Amf(encoder) => encoder.drain(),
            Self::Software(encoder) => encoder.drain(),
        }
    }

    fn output(&mut self, write: impl FnMut(i64, &[u8]) -> Result<()>) -> Result<bool> {
        match self {
            Self::Nvenc(encoder) => encoder.output(write),
            Self::Amf(encoder) => encoder.output(write),
            Self::Software(encoder) => encoder.output(write),
        }
    }
}

struct Pipeline<'a> {
    input: (u32, u32),
    size: (u32, u32),
    target_height: u32,
    profile: Profile,
    fps: u32,
    bitrate: u32,
    converter: Converter,
    encoder: Encoder<'a>,
}

const SIMULCAST_LAYERS: usize = 2;

fn lower_dimensions((width, height): (u32, u32), layer: usize) -> (u32, u32) {
    let short_limit = 360 * layer as u32;
    let short = width.min(height);
    let long = width.max(height);
    let (num, den) = if short * 1280 < long * short_limit {
        (1280.min(long), long)
    } else {
        (short_limit.min(short), short)
    };
    (width * num / den & !1, height * num / den & !1)
}

struct LowerLayer<'a> {
    pipeline: Option<Pipeline<'a>>,
    bitrate: Option<u32>,
    needs_idr: bool,
    next: Instant,
}

impl LowerLayer<'_> {
    fn clear(&mut self) {
        self.pipeline = None;
        self.needs_idr = true;
    }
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
    let hardware = Hardware::open(&capture, software);
    let mut pipeline: Option<Pipeline<'_>> = None;
    let mut layer_count = 0;
    let mut layers: [LowerLayer<'_>; SIMULCAST_LAYERS] = std::array::from_fn(|_| LowerLayer {
        pipeline: None,
        bitrate: None,
        needs_idr: true,
        next: Instant::now(),
    });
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
                Command::Keyframe { layer: 0 } => {
                    needs_idr = true;
                    requested_idr = Some(Instant::now());
                }
                Command::Keyframe { layer } => {
                    if let Some(layer) = layers.get_mut(layer - 1) {
                        layer.needs_idr = true;
                    }
                }
                Command::Bitrate { layer: 0, bitrate } => {
                    settings.bitrate = Settings {
                        bitrate,
                        ..settings
                    }
                    .validate()?
                    .bitrate;
                }
                Command::Bitrate { layer, bitrate } => {
                    if let Some(layer) = layers.get_mut(layer - 1) {
                        layer.bitrate = Some(
                            Settings {
                                bitrate,
                                ..settings
                            }
                            .validate()?
                            .bitrate,
                        );
                    }
                }
                Command::Layers { count } => {
                    ensure!(count <= SIMULCAST_LAYERS, "número de camadas inválido");
                    for layer in &mut layers[count..] {
                        layer.clear();
                        layer.bitrate = None;
                    }
                    layer_count = count;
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
        // Deliver the lower access units before the original triggers the canvas paint.
        for (index, layer) in layers[..layer_count].iter_mut().enumerate() {
            if let Some(p) = &mut layer.pipeline {
                p.encoder
                    .output(|pts, bytes| output.write(index + 1, pts, p.size, bytes))?;
            }
        }
        if let Some(p) = &mut pipeline {
            p.encoder
                .output(|pts, bytes| output.write(0, pts, p.size, bytes))?;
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
                    for layer in &mut layers {
                        layer.clear();
                    }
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
                let profile = if layer_count > 0 {
                    Profile::ConstrainedBaseline
                } else {
                    Profile::High
                };
                if pipeline.as_ref().is_none_or(|p| {
                    p.profile != profile
                        || p.fps != settings.fps
                        || p.target_height != settings.height
                        || (settled && p.size != size)
                }) {
                    // Retire the old sequence before emitting the new SPS/PPS on an IDR.
                    drop(pipeline.take());
                    let converter = Converter::new(&capture.device, source, size, settings.fps)
                        .context("VideoProcessor")?;
                    let encoder = Encoder::new(
                        hardware.as_ref(),
                        &capture.device,
                        size,
                        settings.fps,
                        settings.bitrate,
                        profile,
                    )?;
                    eprintln!(
                        "WGC + {}: {}×{} a {} fps",
                        encoder.name(),
                        size.0,
                        size.1,
                        settings.fps
                    );
                    output.encoder(
                        0,
                        encoder.id(),
                        profile,
                        now.duration_since(start).as_micros() as i64 * 10,
                    )?;
                    pipeline = Some(Pipeline {
                        input: source,
                        size,
                        target_height: settings.height,
                        profile,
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
                let pts = now.duration_since(start).as_micros() as i64 * 10;
                let lower_fps = settings.fps.min(30);
                let lower_period = Duration::from_secs_f64(1.0 / f64::from(lower_fps));
                for (index, layer) in layers[..layer_count].iter_mut().enumerate() {
                    if now < layer.next {
                        continue;
                    }
                    layer.next += lower_period;
                    if layer.next <= now {
                        layer.next = now + lower_period;
                    }
                    let number = index + 1;
                    let size = lower_dimensions(p.size, number);
                    ensure!(
                        size.0 >= 2 && size.1 >= 2,
                        "camada {number} sem dimensões válidas"
                    );
                    let bitrate =
                        layer
                            .bitrate
                            .unwrap_or(if number == 1 { 1_000_000 } else { 3_000_000 });
                    if layer
                        .pipeline
                        .as_ref()
                        .is_none_or(|p| p.size != size || p.fps != lower_fps)
                    {
                        layer.clear();
                        let runtime = hardware
                            .as_ref()
                            .context("Simulcast requer encoder de placa")?;
                        let converter = Converter::new(&capture.device, source, size, lower_fps)
                            .with_context(|| format!("VideoProcessor da camada {number}"))?;
                        let encoder = runtime
                            .encoder(size, lower_fps, bitrate, 31, profile)
                            .with_context(|| format!("encoder da camada {number}"))?;
                        eprintln!(
                            "WGC + {} camada {number}: {}×{} a {lower_fps} fps (nível 3.1)",
                            encoder.name(),
                            size.0,
                            size.1
                        );
                        output.encoder(number, encoder.id(), profile, pts)?;
                        layer.pipeline = Some(Pipeline {
                            input: source,
                            size,
                            target_height: 0,
                            profile,
                            fps: lower_fps,
                            bitrate,
                            converter,
                            encoder,
                        });
                    }
                    let p = layer.pipeline.as_mut().unwrap();
                    if p.input != source {
                        p.converter = Converter::new(&capture.device, source, p.size, p.fps)
                            .with_context(|| format!("VideoProcessor da camada {number}"))?;
                        p.input = source;
                    }
                    if p.bitrate != bitrate {
                        p.encoder.set_bitrate(bitrate)?;
                        p.bitrate = bitrate;
                    }
                    let texture = p
                        .converter
                        .nv12(frame, p.encoder.reusable_texture())
                        .with_context(|| format!("BGRA → NV12 da camada {number}"))?;
                    if p.encoder.submit(&texture, pts, layer.needs_idr)? {
                        layer.needs_idr = false;
                    }
                }
                let texture = p
                    .converter
                    .nv12(frame, p.encoder.reusable_texture())
                    .context("BGRA → NV12")?;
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
    if let Some(mut p) = pipeline {
        p.encoder.drain()?;
        let until = Instant::now() + Duration::from_secs(1);
        while !p
            .encoder
            .output(|pts, bytes| output.write(0, pts, p.size, bytes))?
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
    fn level_31_layers_fit_macroblock_limits() {
        for dimensions in [(3440, 1440), (1080, 1920), (7680, 720), (1920, 1080)] {
            for layer in 1..=2 {
                let (w, h) = lower_dimensions(dimensions, layer);
                assert_eq!(w % 2 + h % 2, 0);
                assert!(w.div_ceil(16) * h.div_ceil(16) <= 3600);
            }
        }
        assert_eq!(lower_dimensions((3440, 1440), 1), (860, 360));
        assert_eq!(lower_dimensions((3440, 1440), 2), (1280, 534));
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
            output.write(0, 3000, (1720, 720), &idr).unwrap();
            assert!(
                output
                    .write(0, 4000, (1720, 720), &[0, 0, 1, 0x65, 0xff])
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
