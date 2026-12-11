// Linux: the screen or window comes from xdg-desktop-portal (the system's own picker) as a
// PipeWire stream, or a capture device (webcam, capture card, v4l2loopback) straight from V4L2,
// and GStreamer scales and encodes it on the GPU:
//   NVIDIA:      cudaupload ! cudaconvertscale ! nvh264enc   (NVENC)
//   AMD / Intel: vapostproc ! vah264enc / vah264lpenc        (VA-API, GStreamer >= 1.22)
//                vaapipostproc ! vaapih264enc                (older gstreamer-vaapi)
//   Processor:   x264enc / openh264enc, reported as "software" so the page falls back.
// Each candidate is tried in turn until one delivers an access unit. The output is the same
// framed Annex B stream as on Windows (protocol.rs), single layer, H.264 High.

use std::{
    env,
    fs::File,
    io::{self, BufWriter, Write},
    os::fd::{AsRawFd, OwnedFd},
    path::Path,
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

use crate::protocol::*;

// ---------------------------------------------------------------------------------------------
// Portal
// ---------------------------------------------------------------------------------------------

// The user closed the portal's dialog: the app treats exit code 3 as a cancelled pick.
#[derive(Debug)]
struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("seleção cancelada no portal")
    }
}

impl std::error::Error for Cancelled {}

pub(crate) const CANCELLED_EXIT: i32 = 3;

// Where the frames come from: the portal, a capture device, or a moving test pattern
// (--test-source) to check the encoders and the protocol without a desktop session.
enum Source {
    Portal(Portal),
    Device(Device),
    Test,
}

impl Source {
    fn description(&self) -> String {
        match self {
            Self::Portal(portal) => portal.source(),
            Self::Device(device) => device.source(),
            Self::Test => {
                "videotestsrc name=src is-live=true pattern=ball ! video/x-raw,width=1920,height=1080,framerate=60/1"
                    .into()
            }
        }
    }

    fn size(&self) -> Option<(u32, u32)> {
        match self {
            Self::Portal(portal) => portal.size,
            Self::Device(device) => Some(device.size),
            Self::Test => Some((1920, 1080)),
        }
    }
}

struct Portal {
    fd: OwnedFd,
    node: u32,
    size: Option<(u32, u32)>,
    // Dropping it ends the portal session (the thread closes it and exits).
    _session: tokio::sync::oneshot::Sender<()>,
}

async fn portal_session(
    ready: mpsc::Sender<Result<(OwnedFd, u32, Option<(u32, u32)>)>>,
    end: tokio::sync::oneshot::Receiver<()>,
) -> ashpd::Result<()> {
    use ashpd::desktop::{
        PersistMode,
        screencast::{CursorMode, Screencast, SourceType},
    };
    let proxy = Screencast::new().await?;
    let session = proxy.create_session().await?;
    let cursors = proxy.available_cursor_modes().await?;
    let cursor = if cursors.contains(CursorMode::Embedded) {
        CursorMode::Embedded
    } else {
        CursorMode::Hidden
    };
    let available = proxy.available_source_types().await?;
    let wanted = SourceType::Monitor | SourceType::Window;
    let types = if available.intersects(wanted) {
        available & wanted
    } else {
        available
    };
    proxy
        .select_sources(&session, cursor, types, false, None, PersistMode::DoNot)
        .await?;
    let streams = proxy.start(&session, None).await?.response()?;
    let Some(stream) = streams.streams().first() else {
        let _ = ready.send(Err(anyhow!("o portal não devolveu nenhuma fonte")));
        return Ok(());
    };
    let node = stream.pipe_wire_node_id();
    let size = stream
        .size()
        .filter(|&(w, h)| w > 0 && h > 0)
        .map(|(w, h)| (w as u32, h as u32));
    let fd = proxy.open_pipe_wire_remote(&session).await?;
    if ready.send(Ok((fd, node, size))).is_ok() {
        let _ = end.await;
    }
    let _ = session.close().await;
    Ok(())
}

impl Portal {
    fn source(&self) -> String {
        format!(
            "pipewiresrc name=src fd={} path={} do-timestamp=true always-copy=false",
            self.fd.as_raw_fd(),
            self.node
        )
    }

    fn open() -> Result<Self> {
        let (ready_tx, ready_rx) = mpsc::channel();
        let (end_tx, end_rx) = tokio::sync::oneshot::channel();
        thread::spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    let _ = ready_tx.send(Err(err.into()));
                    return;
                }
            };
            let error = ready_tx.clone();
            runtime.block_on(async move {
                if let Err(err) = portal_session(ready_tx, end_rx).await {
                    let message = match err {
                        ashpd::Error::Response(ashpd::desktop::ResponseError::Cancelled) => {
                            anyhow::Error::new(Cancelled)
                        }
                        err => anyhow!("portal de captura: {err}"),
                    };
                    let _ = error.send(Err(message));
                }
            });
        });
        let (fd, node, size) = ready_rx
            .recv()
            .context("o portal de captura encerrou sem resposta")??;
        eprintln!(
            "Portal: nó PipeWire {node}{}",
            size.map_or(String::new(), |(w, h)| format!(", {w}×{h}"))
        );
        Ok(Self {
            fd,
            node,
            size,
            _session: end_tx,
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Capture devices
// ---------------------------------------------------------------------------------------------

#[derive(serde::Serialize)]
struct DeviceInfo {
    // The V4L2 node, /dev/videoN.
    id: String,
    name: String,
}

// A V4L2 node path, the only thing the page can name: it goes into a pipeline description.
fn valid_device_path(path: &str) -> bool {
    path.strip_prefix("/dev/video")
        .is_some_and(|n| !n.is_empty() && n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()))
}

fn v4l2_devices() -> Vec<(String, gst::Device)> {
    let Some(provider) = gst::DeviceProviderFactory::by_name("v4l2deviceprovider") else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    provider
        .devices()
        .into_iter()
        .filter_map(|device| {
            let properties = device.properties()?;
            let path = properties
                .get::<String>("device.path")
                .or_else(|_| properties.get::<String>("api.v4l2.path"))
                .ok()?;
            (valid_device_path(&path) && seen.insert(path.clone())).then_some((path, device))
        })
        .collect()
}

fn list_devices() -> Vec<DeviceInfo> {
    v4l2_devices()
        .into_iter()
        .filter(|(_, device)| device.caps().is_some_and(|caps| !modes_of(&caps).is_empty()))
        .map(|(id, device)| DeviceInfo {
            id,
            name: device.display_name().to_string(),
        })
        .collect()
}

// One mode the device offers, with what the pipeline needs to ask for it exactly.
struct DeviceMode {
    mode: crate::modes::Mode,
    // "video/x-raw" + format, or "image/jpeg".
    media: String,
    rate: gst::Fraction,
}

fn fractions(structure: &gst::StructureRef) -> Vec<gst::Fraction> {
    let Ok(value) = structure.value("framerate") else {
        return Vec::new();
    };
    if let Ok(rate) = value.get::<gst::Fraction>() {
        return vec![rate];
    }
    if let Ok(list) = value.get::<gst::List>() {
        return list.iter().filter_map(|v| v.get::<gst::Fraction>().ok()).collect();
    }
    if let Ok(range) = value.get::<gst::FractionRange>() {
        return vec![range.max()];
    }
    Vec::new()
}

fn modes_of(caps: &gst::Caps) -> Vec<DeviceMode> {
    let mut modes = Vec::new();
    for structure in caps.iter() {
        let media = match structure.name().as_str() {
            "image/jpeg" => "image/jpeg".to_string(),
            "video/x-raw" => match structure.get::<&str>("format") {
                Ok(format) if format.bytes().all(|b| b.is_ascii_alphanumeric()) => {
                    format!("video/x-raw,format={format}")
                }
                _ => continue,
            },
            _ => continue,
        };
        let (Ok(width), Ok(height)) = (structure.get::<i32>("width"), structure.get::<i32>("height")) else {
            continue;
        };
        if width <= 0 || height <= 0 {
            continue;
        }
        let rank = match media.as_str() {
            "video/x-raw,format=NV12" => 3,
            "video/x-raw,format=YUY2" => 2,
            "image/jpeg" => 1,
            _ => 0,
        };
        for rate in fractions(structure) {
            if rate.numer() <= 0 || rate.denom() <= 0 {
                continue;
            }
            modes.push(DeviceMode {
                mode: crate::modes::Mode {
                    width: width as u32,
                    height: height as u32,
                    fps: f64::from(rate.numer()) / f64::from(rate.denom()),
                    rank,
                },
                media: media.clone(),
                rate,
            });
        }
    }
    modes
}

struct Device {
    path: String,
    caps: String,
    jpeg: bool,
    size: (u32, u32),
}

impl Device {
    fn open(path: &str, fps: u32) -> Result<Self> {
        ensure!(valid_device_path(path), "dispositivo inválido: {path}");
        let (_, device) = v4l2_devices()
            .into_iter()
            .find(|(p, _)| p == path)
            .with_context(|| format!("dispositivo {path} não encontrado"))?;
        let caps = device.caps().context("o dispositivo não informou formatos")?;
        let modes = modes_of(&caps);
        let plain: Vec<_> = modes.iter().map(|m| m.mode).collect();
        let chosen = crate::modes::best_mode(&plain, fps)
            .map(|index| &modes[index])
            .context("nenhum formato de vídeo utilizável no dispositivo")?;
        let mode = chosen.mode;
        eprintln!(
            "Dispositivo {}: {}×{} a {:.2} fps ({})",
            device.display_name(),
            mode.width,
            mode.height,
            mode.fps,
            chosen.media
        );
        Ok(Self {
            path: path.to_string(),
            caps: format!(
                "{},width={},height={},framerate={}/{}",
                chosen.media,
                mode.width,
                mode.height,
                chosen.rate.numer(),
                chosen.rate.denom()
            ),
            jpeg: chosen.media == "image/jpeg",
            size: (mode.width, mode.height),
        })
    }

    fn source(&self) -> String {
        format!(
            "v4l2src name=src device={} do-timestamp=true ! {}{}",
            self.path,
            self.caps,
            if self.jpeg { " ! jpegdec" } else { "" }
        )
    }
}

// ---------------------------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Candidate {
    // Reported to the page in the type 3 message.
    id: &'static str,
    // For logs and --list.
    name: &'static str,
    // Elements that must exist for this candidate.
    needs: &'static [&'static str],
    // Raw video → encoder input; `{caps}` receives the size and format.
    convert: &'static str,
    memory: &'static str,
    format: &'static str,
    encoder: &'static str,
    // Encoder properties as strings, applied only where the property exists.
    properties: &'static [(&'static str, &'static str)],
    // The encoder's "bitrate" unit: kbit/s for all but openh264enc (bit/s).
    bitrate_scale: u32,
}

const CANDIDATES: &[Candidate] = &[
    Candidate {
        id: "nvenc",
        name: "NVENC (CUDA)",
        needs: &["cudaupload", "cudaconvertscale", "nvh264enc"],
        convert: "cudaupload ! cudaconvertscale",
        memory: "(memory:CUDAMemory)",
        format: "NV12",
        encoder: "nvh264enc",
        properties: &[
            ("rc-mode", "cbr"),
            ("gop-size", "-1"),
            ("bframes", "0"),
            ("zerolatency", "true"),
            ("rc-lookahead", "0"),
            ("preset", "low-latency-hq"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "nvenc",
        name: "NVENC",
        needs: &["nvh264enc"],
        convert: "videoconvert ! videoscale",
        memory: "",
        format: "NV12",
        encoder: "nvh264enc",
        properties: &[
            ("rc-mode", "cbr"),
            ("gop-size", "-1"),
            ("bframes", "0"),
            ("zerolatency", "true"),
            ("rc-lookahead", "0"),
            ("preset", "low-latency-hq"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "vaapi",
        name: "VA-API (va)",
        needs: &["vapostproc", "vah264enc"],
        convert: "vapostproc",
        memory: "(memory:VAMemory)",
        format: "NV12",
        encoder: "vah264enc",
        properties: &[
            ("rate-control", "cbr"),
            ("key-int-max", "1024"),
            ("b-frames", "0"),
            ("ref-frames", "1"),
            ("target-usage", "7"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "vaapi",
        name: "VA-API (va, low power)",
        needs: &["vapostproc", "vah264lpenc"],
        convert: "vapostproc",
        memory: "(memory:VAMemory)",
        format: "NV12",
        encoder: "vah264lpenc",
        properties: &[
            ("rate-control", "cbr"),
            ("key-int-max", "1024"),
            ("b-frames", "0"),
            ("ref-frames", "1"),
            ("target-usage", "7"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "vaapi",
        name: "VA-API (gstreamer-vaapi)",
        needs: &["vaapipostproc", "vaapih264enc"],
        convert: "vaapipostproc",
        memory: "(memory:VASurface)",
        format: "NV12",
        encoder: "vaapih264enc",
        properties: &[
            ("rate-control", "cbr"),
            ("keyframe-period", "0"),
            ("max-bframes", "0"),
            ("tune", "low-power"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "software",
        name: "x264 (processador)",
        needs: &["x264enc"],
        convert: "videoconvert ! videoscale",
        memory: "",
        format: "I420",
        encoder: "x264enc",
        properties: &[
            ("tune", "zerolatency"),
            ("speed-preset", "ultrafast"),
            ("key-int-max", "0"),
            ("bframes", "0"),
        ],
        bitrate_scale: 1,
    },
    Candidate {
        id: "software",
        name: "OpenH264 (processador)",
        needs: &["openh264enc"],
        convert: "videoconvert ! videoscale",
        memory: "",
        format: "I420",
        encoder: "openh264enc",
        properties: &[("rate-control", "bitrate"), ("gop-size", "0")],
        bitrate_scale: 1000,
    },
];

fn has_nvidia() -> bool {
    Path::new("/proc/driver/nvidia/version").exists()
}

fn available(candidate: &Candidate) -> bool {
    candidate
        .needs
        .iter()
        .all(|name| gst::ElementFactory::find(name).is_some())
}

fn candidates(software: bool, only: Option<&str>) -> Vec<Candidate> {
    let nvidia = has_nvidia();
    CANDIDATES
        .iter()
        .copied()
        .filter(|c| only.is_none_or(|id| c.id == id || c.encoder == id))
        .filter(|c| !software || c.id == "software")
        // NVENC only with the NVIDIA driver loaded; the others are tried in order.
        .filter(|c| c.id != "nvenc" || nvidia || only.is_some())
        .filter(available)
        .collect()
}

fn set_property(element: &gst::Element, name: &str, value: &str) {
    let Some(spec) = element.find_property(name) else {
        return;
    };
    match glib_value(value, spec.value_type()) {
        Some(value) => element.set_property_from_value(name, &value),
        None => eprintln!("{}: valor {value:?} recusado para {name}", element.name()),
    }
}

fn glib_value(value: &str, type_: gst::glib::Type) -> Option<gst::glib::Value> {
    gst::glib::Value::deserialize(value, type_).ok()
}

// ---------------------------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------------------------

struct Pipeline {
    pipeline: gst::Pipeline,
    sink: gst_app::AppSink,
    encoder: gst::Element,
    candidate: Candidate,
    fps: u32,
    height: u32,
    profile: Profile,
    bitrate: u32,
}

impl Pipeline {
    fn new(source: &Source, candidate: Candidate, settings: Settings) -> Result<Self> {
        let caps = match source.size() {
            Some(size) => {
                // A capture device goes out at its own size, whatever the screen resolution.
                let height = if matches!(source, Source::Device(_)) {
                    0
                } else {
                    settings.height
                };
                let (width, height) = Settings { height, ..settings }.dimensions(size);
                format!(",width={width},height={height}")
            }
            // Unknown size: no scaling, only the encoder's format.
            None => String::new(),
        };
        let fps = settings.fps;
        // The portal sends a frame only when the picture changes. keepalive-time repeats the last
        // one, and videorate turns that into a constant rate the encoder can budget for.
        let description = format!(
            "{source} \
             ! videorate ! video/x-raw(ANY),framerate={fps}/1 \
             ! queue max-size-buffers=2 leaky=downstream \
             ! {convert} ! video/x-raw{memory},format={format}{caps} \
             ! {encoder} name=enc \
             ! video/x-h264,profile={profile} \
             ! h264parse config-interval=-1 \
             ! video/x-h264,stream-format=byte-stream,alignment=au \
             ! appsink name=sink sync=false max-buffers=16 drop=false",
            source = source.description(),
            convert = candidate.convert,
            memory = candidate.memory,
            format = candidate.format,
            encoder = candidate.encoder,
            profile = settings.profile.name(),
        );
        let pipeline = gst::parse::launch(&description)
            .with_context(|| format!("pipeline {}", candidate.name))?
            .downcast::<gst::Pipeline>()
            .map_err(|_| anyhow!("pipeline inválida"))?;
        let capture = pipeline.by_name("src").context("fonte ausente")?;
        set_property(&capture, "keepalive-time", &(1000 / fps).max(10).to_string());
        let encoder = pipeline.by_name("enc").context("encoder ausente")?;
        for (name, value) in candidate.properties {
            set_property(&encoder, name, value);
        }
        let bitrate = settings.bitrate;
        set_bitrate(&encoder, candidate, bitrate);
        let sink = pipeline
            .by_name("sink")
            .context("appsink ausente")?
            .downcast::<gst_app::AppSink>()
            .map_err(|_| anyhow!("appsink inválido"))?;
        Ok(Self {
            pipeline,
            sink,
            encoder,
            candidate,
            fps,
            height: settings.height,
            profile: settings.profile,
            bitrate,
        })
    }

    fn set_bitrate(&mut self, bitrate: u32) {
        if self.bitrate != bitrate {
            set_bitrate(&self.encoder, self.candidate, bitrate);
            self.bitrate = bitrate;
        }
    }

    fn keyframe(&self) {
        let event = gst_video::UpstreamForceKeyUnitEvent::builder()
            .all_headers(true)
            .build();
        if !self.sink.send_event(event) {
            eprintln!("O encoder não aceitou o pedido de IDR");
        }
    }

    // Takes everything the bus reported: an error ends this pipeline.
    fn check_bus(&self) -> Result<()> {
        let Some(bus) = self.pipeline.bus() else {
            return Ok(());
        };
        while let Some(message) = bus.pop() {
            match message.view() {
                gst::MessageView::Error(err) => bail!(
                    "{}: {} ({})",
                    err.src().map_or_else(|| "?".into(), |s| s.name().to_string()),
                    err.error(),
                    err.debug().unwrap_or_default()
                ),
                gst::MessageView::Eos(_) => bail!("a fonte de captura terminou"),
                gst::MessageView::Warning(warning) => eprintln!(
                    "Aviso do GStreamer: {} ({})",
                    warning.error(),
                    warning.debug().unwrap_or_default()
                ),
                _ => {}
            }
        }
        Ok(())
    }

    // Writes every access unit ready within `wait`.
    fn pump(&self, wait: Duration, output: &mut Output<'_>) -> Result<()> {
        let mut timeout = gst::ClockTime::from_nseconds(wait.as_nanos() as u64);
        while let Some(sample) = self.sink.try_pull_sample(timeout) {
            timeout = gst::ClockTime::ZERO;
            write_sample(&sample, output)?;
        }
        self.check_bus()
    }

    fn start(&self) -> Result<()> {
        self.pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| anyhow!("{} não iniciou", self.candidate.name))?;
        Ok(())
    }
}

impl Drop for Pipeline {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

fn write_sample(sample: &gst::Sample, output: &mut Output<'_>) -> Result<()> {
    let buffer = sample.buffer().context("amostra sem buffer")?;
    let map = buffer.map_readable()?;
    let size = sample
        .caps()
        .and_then(|caps| caps.structure(0))
        .and_then(|s| Some((s.get::<i32>("width").ok()?, s.get::<i32>("height").ok()?)))
        .map_or((0, 0), |(w, h)| (w as u32, h as u32));
    ensure!(size.0 > 0 && size.1 > 0, "encoder sem dimensões");
    // Header timestamps are 100 ns units on both platforms.
    let pts = buffer.pts().map_or(0, |pts| pts.nseconds() / 100) as i64;
    output.write(0, pts, size, &map)
}

fn set_bitrate(encoder: &gst::Element, candidate: Candidate, bitrate: u32) {
    let value = if candidate.bitrate_scale == 1 {
        bitrate / 1000
    } else {
        bitrate
    };
    set_property(encoder, "bitrate", &value.to_string());
}

// Opens the first candidate that delivers an IDR, writing it (and what follows) to `output`.
fn open_pipeline(
    source: &Source,
    list: &[Candidate],
    settings: Settings,
    output: &mut Output<'_>,
) -> Result<Pipeline> {
    let mut errors = Vec::new();
    for &candidate in list {
        let attempt = (|| -> Result<Pipeline> {
            let pipeline = Pipeline::new(source, candidate, settings)?;
            pipeline.start()?;
            let until = Instant::now() + Duration::from_secs(6);
            while Instant::now() < until {
                // Announce the encoder only once it works: the page drops the native capture
                // as soon as it hears "software".
                if let Some(sample) = pipeline.sink.try_pull_sample(gst::ClockTime::from_mseconds(50)) {
                    output.encoder(0, candidate.id, settings.profile, 0)?;
                    write_sample(&sample, output)?;
                    return Ok(pipeline);
                }
                pipeline.check_bus()?;
            }
            bail!("{} não entregou quadros em 6 s", candidate.name)
        })();
        match attempt {
            Ok(pipeline) => {
                eprintln!(
                    "PipeWire + {}: {} fps, {} kbps",
                    candidate.name,
                    settings.fps,
                    settings.bitrate / 1000
                );
                return Ok(pipeline);
            }
            Err(err) => {
                eprintln!("{} indisponível: {err:#}", candidate.name);
                errors.push(format!("{}: {err:#}", candidate.name));
            }
        }
    }
    if errors.is_empty() {
        bail!("nenhum encoder H.264 do GStreamer encontrado (instale os plugins VA-API ou NVENC)");
    }
    bail!("nenhum encoder funcionou: {}", errors.join("; "))
}

// ---------------------------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------------------------

// What to capture, decided by the command line or the page's start.
enum Pick {
    Portal,
    Device(String),
    Test,
}

fn record(
    pick: Pick,
    software: bool,
    only: Option<&str>,
    mut settings: Settings,
    seconds: Option<u64>,
    commands: Option<&mpsc::Receiver<Command>>,
    output: &mut Output<'_>,
) -> Result<()> {
    let list = candidates(software, only);
    let source = match pick {
        Pick::Test => Source::Test,
        Pick::Device(path) => Source::Device(Device::open(&path, settings.fps)?),
        Pick::Portal => Source::Portal(Portal::open()?),
    };
    let mut pipeline = open_pipeline(&source, &list, settings, output)?;
    let start = Instant::now();
    let deadline = seconds.map(|s| start + Duration::from_secs(s));
    loop {
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            break;
        }
        pipeline.pump(Duration::from_millis(2), output)?;
        let command = match commands {
            Some(rx) => match rx.try_recv() {
                Ok(command) => Some(command),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(mpsc::TryRecvError::Disconnected) => break,
            },
            None => None,
        };
        let Some(command) = command else { continue };
        let mut rebuild = false;
        match command {
            Command::Stop => break,
            Command::Keyframe { layer: 0 } => pipeline.keyframe(),
            Command::Bitrate { layer: 0, bitrate } => {
                settings.bitrate = Settings { bitrate, ..settings }.validate()?.bitrate;
                pipeline.set_bitrate(settings.bitrate);
            }
            Command::Keyframe { .. } | Command::Bitrate { .. } => {}
            Command::Layers { count } => {
                if count > 0 {
                    eprintln!("Simulcast ainda não existe no Linux: camada única");
                }
            }
            Command::Fps { fps } => {
                settings.fps = Settings { fps, ..settings }.validate()?.fps;
                rebuild = pipeline.fps != settings.fps;
            }
            Command::Start {
                settings: updated, ..
            } => {
                settings = updated.validate()?;
                rebuild = pipeline.fps != settings.fps
                    || pipeline.height != settings.height
                    || pipeline.profile != settings.profile;
                pipeline.set_bitrate(settings.bitrate);
            }
        }
        if rebuild {
            // A new encoder starts with SPS/PPS and an IDR at the new size or rate.
            let candidate = pipeline.candidate;
            drop(pipeline);
            pipeline = open_pipeline(&source, &[candidate], settings, output)?;
        }
    }
    drop(pipeline);
    output.writer.flush()?;
    ensure!(output.frames > 0, "nenhum quadro codificado");
    eprintln!(
        "{} quadros em {:.2} s",
        output.frames,
        start.elapsed().as_secs_f64()
    );
    Ok(())
}

fn list_encoders() {
    let nvidia = has_nvidia();
    eprintln!("Driver NVIDIA: {}", if nvidia { "sim" } else { "não" });
    for candidate in CANDIDATES {
        let missing: Vec<_> = candidate
            .needs
            .iter()
            .filter(|name| gst::ElementFactory::find(name).is_none())
            .collect();
        if missing.is_empty() {
            eprintln!("  {:<28} disponível", candidate.name);
        } else {
            eprintln!("  {:<28} falta {missing:?}", candidate.name);
        }
    }
    for element in ["pipewiresrc", "v4l2src", "jpegdec", "h264parse", "videorate"] {
        if gst::ElementFactory::find(element).is_none() {
            eprintln!("Falta o elemento {element} (plugin do GStreamer)");
        }
    }
}

pub(crate) fn main() -> Result<()> {
    match run() {
        Err(err) if err.downcast_ref::<Cancelled>().is_some() => {
            eprintln!("{err}");
            std::process::exit(CANCELLED_EXIT)
        }
        result => result,
    }
}

fn run() -> Result<()> {
    gst::init().context("GStreamer não iniciou")?;
    let mut args = env::args().skip(1);
    let mut out = None;
    let mut seconds = None;
    let mut software = false;
    let mut test_source = false;
    let mut only = None;
    let mut device = None;
    let mut settings = Settings::default();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" => {
                eprintln!(
                    "kscreen-capture [--list] [--list-devices] [--out arquivo.h264 --seconds N] [--test-source | --device /dev/videoN] [--software] [--encoder nvenc|vaapi|software|<elemento>] [--fps N] [--height N] [--bitrate BPS]"
                );
                return Ok(());
            }
            "--list" => {
                list_encoders();
                return Ok(());
            }
            "--software" => {
                software = true;
                continue;
            }
            "--test-source" => {
                test_source = true;
                continue;
            }
            "--list-devices" => {
                println!("{}", serde_json::to_string(&list_devices())?);
                return Ok(());
            }
            _ => {}
        }
        let value = args
            .next()
            .with_context(|| format!("falta valor para {arg}"))?;
        match arg.as_str() {
            "--out" => out = Some(value),
            "--seconds" => seconds = Some(value.parse::<u64>()?),
            "--encoder" => only = Some(value),
            "--device" => device = Some(value),
            "--fps" => settings.fps = value.parse()?,
            "--height" => settings.height = value.parse()?,
            "--bitrate" => settings.bitrate = value.parse()?,
            "--profile" => settings.profile = Profile::parse(&value)?,
            _ => bail!("opção desconhecida: {arg}"),
        }
    }
    if let Some(path) = out {
        let seconds = seconds.context("--out exige --seconds")?;
        ensure!((1..=86_400).contains(&seconds), "--seconds fora de 1–86400");
        let settings = settings.validate()?;
        let mut output = Output {
            writer: BufWriter::new(Box::new(File::create(path)?)),
            stream: false,
            frames: 0,
        };
        let pick = match (test_source, device) {
            (true, _) => Pick::Test,
            (false, Some(path)) => Pick::Device(path),
            (false, None) => Pick::Portal,
        };
        return record(
            pick,
            software,
            only.as_deref(),
            settings,
            Some(seconds),
            None,
            &mut output,
        );
    }
    ensure!(seconds.is_none(), "--seconds exige --out");
    let rx = commands();
    // The page's start carries the settings and, for a device, its node; a screen or window is
    // picked in the portal.
    match rx.recv_timeout(Duration::from_secs(30)) {
        Ok(Command::Start {
            settings: requested,
            device: start_device,
            ..
        }) => {
            let pick = match (test_source, start_device.or(device)) {
                (true, _) => Pick::Test,
                (false, Some(path)) => Pick::Device(path),
                (false, None) => Pick::Portal,
            };
            let mut output = Output {
                writer: BufWriter::new(Box::new(io::stdout().lock())),
                stream: true,
                frames: 0,
            };
            let result = record(
                pick,
                software,
                only.as_deref(),
                requested.validate()?,
                None,
                Some(&rx),
                &mut output,
            );
            output.writer.flush().ok();
            result
        }
        Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => Ok(()),
        Ok(_) => bail!("primeiro comando precisa ser start"),
        Err(RecvTimeoutError::Timeout) => bail!("nenhum start recebido"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_are_well_formed() {
        for candidate in CANDIDATES {
            assert!(!candidate.needs.is_empty());
            assert!(candidate.needs.contains(&candidate.encoder));
            assert!(matches!(candidate.id, "nvenc" | "vaapi" | "software"));
        }
        // Hardware first: the software encoders close the list.
        let first_software = CANDIDATES.iter().position(|c| c.id == "software").unwrap();
        assert!(CANDIDATES[first_software..].iter().all(|c| c.id == "software"));
    }

    #[test]
    fn device_paths_and_modes() {
        assert!(valid_device_path("/dev/video0"));
        assert!(valid_device_path("/dev/video12"));
        assert!(!valid_device_path("/dev/video"));
        assert!(!valid_device_path("/dev/video0 ! filesink location=/x"));
        assert!(!valid_device_path("/dev/sda"));
        gst::init().unwrap();
        let caps: gst::Caps = "video/x-raw,format=YUY2,width=1920,height=1080,framerate={ 60/1, 30/1 }; \
             image/jpeg,width=3840,height=2160,framerate=30/1; \
             video/x-raw,format=NV12,width=1280,height=720,framerate=(fraction)[ 1/1, 120/1 ]"
            .parse()
            .unwrap();
        let modes = modes_of(&caps);
        assert_eq!(modes.len(), 4);
        let plain: Vec<_> = modes.iter().map(|m| m.mode).collect();
        let best = &modes[crate::modes::best_mode(&plain, 60).unwrap()];
        assert_eq!((best.mode.width, best.media.as_str()), (1920, "video/x-raw,format=YUY2"));
        let best = &modes[crate::modes::best_mode(&plain, 30).unwrap()];
        assert_eq!((best.mode.width, best.media.as_str()), (3840, "image/jpeg"));
    }
}
