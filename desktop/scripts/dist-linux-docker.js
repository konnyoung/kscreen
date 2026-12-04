'use strict';
// Builds the Linux packages (AppImage + Flatpak) inside Docker, from Windows or any OS.
// The project is copied into the container, so the host's node_modules stay untouched.
// Output: release/kscreen-<version>-x86_64.AppImage and release/kscreen-<version>-x86_64.flatpak
// (only the AppImage with --appimage).
//
// flatpak-builder needs to create its own sandboxes, so the container runs --privileged, and the
// first build downloads the Freedesktop runtime/SDK and the Electron base app from Flathub
// (cached in the kscreen-flatpak volume for the next builds).
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'release');
const image = process.env.KSCREEN_BUILDER_IMAGE || 'docker.io/electronuserland/builder:20';
// --appimage: only the AppImage (no Flatpak, so no flatpak-builder or Flathub downloads).
const appImageOnly = process.argv.includes('--appimage');
// --test-frontend: the AppImage carries this checkout's built site (../dist, from `npm run build`)
// and serves it over the real origin (src/test-frontend.js), to test before a deploy. Named
// kscreen-<version>-x86_64-teste.AppImage so it never replaces the release one.
const testFrontend = process.argv.includes('--test-frontend');
const frontend = path.resolve(root, '..', 'dist');
const builder = [
  'npx electron-builder --linux AppImage',
  ...(appImageOnly ? [] : ['flatpak']),
  ...(testFrontend ? ["-c.extraResources=test-frontend", "-c.appImage.artifactName='kscreen-${version}-${arch}-teste.AppImage'"] : []),
  '--publish never'
].join(' ');

const script = [
  'set -e',
  ...(appImageOnly ? [] : [
    'command -v flatpak-builder >/dev/null || (apt-get update -qq && apt-get install -y -qq flatpak flatpak-builder >/dev/null)',
    'flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo'
  ]),
  // The Rust build folders stay out; the Linux helper itself (kscreen-capture-linux) goes in.
  'mkdir -p /work && cd /src && tar --exclude=./node_modules --exclude=./release --exclude=./native/kscreen-capture/target --exclude=./native/kscreen-capture/target-linux -cf - . | (cd /work && tar -xf -)',
  'chmod +x /work/native/kscreen-capture/kscreen-capture-linux 2>/dev/null || true',
  ...(testFrontend ? ['mkdir -p /work/test-frontend && cp -r /frontend/index.html /frontend/assets /work/test-frontend/'] : []),
  'cd /work && npm ci --no-audit --no-fund',
  'cd /work && ' + builder,
  appImageOnly ? 'cp release/*.AppImage /out/' : 'cp release/*.AppImage release/*.flatpak /out/',
  'chmod a+rw /out/*'
].join(' && ');

// Docker, or Podman where there is no Docker (Fedora). KSCREEN_CONTAINER picks one explicitly.
// Rootless Podman on Fedora builds the AppImage, but flatpak-builder fails there ("fsetxattr
// security.selinux: Operation not supported"). Then build the Flatpak on the host instead, with
// flatpak-builder (dnf) or Flathub's org.flatpak.Builder behind a `flatpak-builder` wrapper
// script on PATH: `npx electron-builder --linux flatpak` in a Linux checkout of this folder.
const engine = process.env.KSCREEN_CONTAINER
  || (spawnSync('docker', ['--version']).status === 0 ? 'docker' : 'podman');
// SELinux (Fedora): the container may only read volumes relabeled for it.
const label = engine === 'podman' ? ',z' : '';

execFileSync(engine, [
  'run', '--rm', '--privileged',
  '-v', `${root}:/src:ro${label}`,
  '-v', `${out}:/out${label ? ':z' : ''}`,
  ...(testFrontend ? ['-v', `${frontend}:/frontend:ro${label}`] : []),
  '-v', 'kscreen-flatpak:/root/.local/share/flatpak',
  '-e', 'ELECTRON_CACHE=/root/.cache/electron',
  '-e', 'ELECTRON_BUILDER_CACHE=/root/.cache/electron-builder',
  image, '/bin/bash', '-c', script
], { stdio: 'inherit' });
console.log(`Pacotes Linux em ${out}`);
