'use strict';
// Builds the Linux kscreen-capture (portal + PipeWire + GStreamer) inside Docker, from Windows or
// any OS. Ubuntu 22.04 keeps the glibc requirement low (2.35) so the AppImage runs on older
// distros; GStreamer itself is loaded from the host at run time.
// Output: native/kscreen-capture/kscreen-capture-linux (packed by electron-builder for Linux).
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const crate = path.resolve(__dirname, '..', 'native', 'kscreen-capture');
const image = process.env.KSCREEN_RUST_IMAGE || 'docker.io/library/ubuntu:22.04';
const test = process.argv.includes('--test');

const script = [
  'set -e',
  'export DEBIAN_FRONTEND=noninteractive PATH=/root/.cargo/bin:$PATH',
  'apt-get update -qq',
  'apt-get install -y -qq --no-install-recommends ca-certificates curl build-essential pkg-config libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev >/dev/null',
  'command -v cargo >/dev/null || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal',
  'cd /src',
  test ? 'cargo test --release --locked' : 'true',
  'cargo build --release --locked',
  'cp target-linux/release/kscreen-capture kscreen-capture-linux',
  'chmod a+rwx kscreen-capture-linux'
].join(' && ');

const engine = process.env.KSCREEN_CONTAINER
  || (spawnSync('docker', ['--version']).status === 0 ? 'docker' : 'podman');
const label = engine === 'podman' ? ':z' : '';

execFileSync(engine, [
  'run', '--rm',
  '-v', `${crate}:/src${label}`,
  '-v', 'kscreen-rustup:/root/.rustup',
  '-v', 'kscreen-cargo-home:/root/.cargo',
  '-e', 'CARGO_TARGET_DIR=/src/target-linux',
  image, '/bin/bash', '-c', script
], { stdio: 'inherit' });
console.log(`Helper Linux em ${path.join(crate, 'kscreen-capture-linux')}`);
