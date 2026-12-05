// Stall watchdog: when no access unit leaves for over a second, says on stderr where the loop is
// (a call that never returns) or what it keeps getting (an encoder that stopped answering).
// The page gives up after 4 s without frames, so this is the only trace of what happened.

use std::{
    sync::{
        OnceLock,
        atomic::{AtomicU8, AtomicU64, Ordering::Relaxed},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy)]
#[repr(u8)]
pub(crate) enum Stage {
    Wait = 0,
    Capture = 1,
    Convert = 2,
    Submit = 3,
    Output = 4,
    Write = 5,
    Acquire = 6,
    CopyDesktop = 7,
    Release = 8,
    CursorInfo = 9,
    CopyFrame = 10,
    CursorDraw = 11,
}

const STAGES: [&str; 12] = [
    "esperando o próximo quadro",
    "pegando o quadro da captura",
    "convertendo para NV12",
    "entregando ao encoder",
    "lendo a saída do encoder",
    "escrevendo no stdout",
    "captura: AcquireNextFrame",
    "captura: CopyResource da área de trabalho",
    "captura: ReleaseFrame",
    "captura: GetCursorInfo/forma do cursor",
    "captura: CopyResource do quadro",
    "cursor: desenho",
];

static START: OnceLock<Instant> = OnceLock::new();
static STAGE: AtomicU8 = AtomicU8::new(0);
static STAGE_AT: AtomicU64 = AtomicU64::new(0);
static LAST_WRITE: AtomicU64 = AtomicU64::new(0);
static SUBMITTED: AtomicU64 = AtomicU64::new(0);
static INPUT_FULL: AtomicU64 = AtomicU64::new(0);
static NEW_FRAMES: AtomicU64 = AtomicU64::new(0);

fn now() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

pub(crate) fn stage(stage: Stage) {
    STAGE.store(stage as u8, Relaxed);
    STAGE_AT.store(now(), Relaxed);
}

pub(crate) fn wrote() {
    LAST_WRITE.store(now(), Relaxed);
}

pub(crate) fn submitted(accepted: bool) {
    if accepted { &SUBMITTED } else { &INPUT_FULL }.fetch_add(1, Relaxed);
}

pub(crate) fn new_frame() {
    NEW_FRAMES.fetch_add(1, Relaxed);
}

pub(crate) fn start() {
    wrote();
    thread::spawn(|| {
        let mut reported = 0;
        let (mut submitted, mut full, mut frames) = (0, 0, 0);
        loop {
            thread::sleep(Duration::from_millis(500));
            let silent = now().saturating_sub(LAST_WRITE.load(Relaxed));
            if silent < 1000 {
                reported = 0;
                continue;
            }
            // Once per second of silence.
            if silent / 1000 == reported {
                continue;
            }
            reported = silent / 1000;
            let stage = STAGE.load(Relaxed) as usize;
            let (s, f, n) = (
                SUBMITTED.load(Relaxed),
                INPUT_FULL.load(Relaxed),
                NEW_FRAMES.load(Relaxed),
            );
            eprintln!(
                "Travado: {silent} ms sem enviar quadro; etapa atual \"{}\" há {} ms; no último segundo: {} entregues ao encoder, {} recusados (fila cheia), {} quadros novos da captura",
                STAGES.get(stage).unwrap_or(&"?"),
                now().saturating_sub(STAGE_AT.load(Relaxed)),
                s - submitted,
                f - full,
                n - frames
            );
            (submitted, full, frames) = (s, f, n);
        }
    });
}
