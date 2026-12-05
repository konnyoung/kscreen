// kscreen-capture: captures a screen or window and encodes H.264 on the GPU for the desktop app.
// Windows: WGC + D3D11 + AMF/NVENC (win.rs). Linux: xdg-desktop-portal + PipeWire + GStreamer
// (linux.rs). Both speak the same stdin/stdout protocol (protocol.rs).

// The Linux helper is single-layer: parts of the shared protocol only serve Windows.
#![cfg_attr(not(windows), allow(dead_code))]

mod diag;
mod modes;
mod protocol;

#[cfg(windows)]
mod amf;
#[cfg(windows)]
mod capture;
#[cfg(windows)]
mod device;
#[cfg(windows)]
mod mf;
#[cfg(windows)]
mod nvenc;
#[cfg(windows)]
mod win;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    win::main()
}

#[cfg(target_os = "linux")]
fn main() -> anyhow::Result<()> {
    linux::main()
}
