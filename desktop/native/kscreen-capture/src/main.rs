#![cfg(all(windows, target_arch = "x86_64"))]

mod amf;
mod capture;

use std::{
    env,
    fs::File,
    io::{self, BufRead, BufWriter, Write},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use capture::{Capture, Converter, Monitor};
use serde::Deserialize;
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

impl Output<'_> {
    fn write(&mut self, pts: i64, (width, height): (u32, u32), bytes: &[u8]) -> Result<()> {
        ensure!(
            bytes.starts_with(&[0, 0, 1]) || bytes.starts_with(&[0, 0, 0, 1]),
            "AMF não retornou Annex B"
        );
        let nals = bytes
            .windows(4)
            .filter(|w| w[..3] == [0, 0, 1])
            .fold(0u32, |mask, w| mask | (1 << (w[3] & 31)));
        let key = nals & (1 << 5) != 0;
        if key {
            const PARAMETER_SETS: u32 = (1 << 7) | (1 << 8);
            ensure!(
                nals & PARAMETER_SETS == PARAMETER_SETS,
                "IDR sem SPS/PPS (NALs: {nals:#x})"
            );
        }
        if self.stream {
            // 20 bytes LE: type(u8)=1, layer(u8)=0, key(u8), reserved(u8),
            // timestamp in µs(u64), width(u16), height(u16), payload size(u32).
            let mut header = [0u8; 20];
            header[0] = 1;
            header[2] = u8::from(key);
            header[4..12].copy_from_slice(&((pts / 10) as u64).to_le_bytes());
            header[12..14].copy_from_slice(&(width as u16).to_le_bytes());
            header[14..16].copy_from_slice(&(height as u16).to_le_bytes());
            header[16..20].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
            self.writer.write_all(&header)?;
        }
        self.writer.write_all(bytes)?;
        if self.stream {
            self.writer.flush()?;
        }
        self.frames += 1;
        Ok(())
    }
}

struct Pipeline<'a> {
    source: (u32, u32),
    size: (u32, u32),
    fps: u32,
    bitrate: u32,
    converter: Converter,
    encoder: amf::Encoder<'a>,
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
    monitor: Monitor,
    mut settings: Settings,
    seconds: Option<u64>,
    commands: Option<&mpsc::Receiver<Command>>,
    output: &mut Output<'_>,
) -> Result<()> {
    let mut capture = Capture::new(monitor).context("WGC")?;
    let amf = amf::Runtime::new(&capture.device).context("Inicialização AMF")?;
    let mut pipeline: Option<Pipeline<'_>> = None;
    let mut current_frame = None;
    let mut needs_idr = true;
    let mut requested_idr = None;
    let start = Instant::now();
    let mut next = start;
    let deadline = seconds.map(|s| start + Duration::from_secs(s));
    let mut command = None;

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
                    // A repeated start updates encoding settings on the open monitor.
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
            capture.latest(&mut current_frame)?;
            if let Some(frame) = current_frame.as_ref() {
                let source = capture.size();
                let size = settings.dimensions(source);
                if pipeline
                    .as_ref()
                    .is_none_or(|p| (p.source, p.size, p.fps) != (source, size, settings.fps))
                {
                    // Retire the old sequence before emitting the new SPS/PPS on an IDR.
                    drop(pipeline.take());
                    let converter = Converter::new(&capture.device, source, size, settings.fps)
                        .context("VideoProcessor")?;
                    let encoder = amf.encoder(size.0, size.1, settings.fps, settings.bitrate)?;
                    pipeline = Some(Pipeline {
                        source,
                        size,
                        fps: settings.fps,
                        bitrate: settings.bitrate,
                        converter,
                        encoder,
                    });
                    needs_idr = true;
                    eprintln!("WGC + AMF: {}×{} a {} fps", size.0, size.1, settings.fps);
                }
                let p = pipeline.as_mut().unwrap();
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
            } else if output.frames == 0 && start.elapsed() > Duration::from_secs(5) {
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
            ensure!(Instant::now() < until, "AMF não terminou o drain");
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
    let mut monitor = 0;
    let mut settings = Settings::default();
    while let Some(arg) = args.next() {
        if arg == "--help" {
            eprintln!(
                "kscreen-capture [--out arquivo.h264 --seconds N [--monitor N] [--fps N] [--height N] [--bitrate BPS]]"
            );
            return Ok(());
        }
        let value = args
            .next()
            .with_context(|| format!("falta valor para {arg}"))?;
        match arg.as_str() {
            "--out" => out = Some(value),
            "--seconds" => seconds = Some(value.parse::<u64>()?),
            "--monitor" => monitor = value.parse()?,
            "--fps" => settings.fps = value.parse()?,
            "--height" => settings.height = value.parse()?,
            "--bitrate" => settings.bitrate = value.parse()?,
            _ => bail!("opção desconhecida: {arg}"),
        }
    }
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
            Monitor::Index(monitor),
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
                settings,
            }) => {
                let target = origin.map_or(Monitor::Index(index.unwrap_or(monitor)), |[x, y]| {
                    Monitor::Origin(x, y)
                });
                let mut output = Output {
                    writer: BufWriter::new(Box::new(io::stdout().lock())),
                    stream: true,
                    frames: 0,
                };
                record(target, settings.validate()?, None, Some(&rx), &mut output)
            }
            Ok(Command::Stop) | Err(_) => Ok(()),
            _ => bail!("primeiro comando precisa ser start"),
        }
    }
}

fn main() -> Result<()> {
    run()
}
