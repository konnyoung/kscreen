'use strict';
// Compiles native/kscreen-audio-mac (universal: Intel + Apple Silicon) with the Swift compiler of
// the Command Line Tools (`xcode-select --install`).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.log('kscreen-audio-mac: só compila no macOS; pulando.');
  process.exit(0);
}
const dir = path.join(__dirname, '..', 'native');
const out = path.join(dir, 'kscreen-audio-mac');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const slices = ['x86_64', 'arm64'].map((arch) => {
  const slice = `${out}-${arch}`;
  run('swiftc', ['-O', '-swift-version', '5', '-target', `${arch}-apple-macos13.0`, '-o', slice, path.join(dir, 'kscreen-audio.swift')]);
  return slice;
});
run('lipo', ['-create', ...slices, '-output', out]);
for (const slice of slices) fs.unlinkSync(slice);
run('codesign', ['--force', '--sign', '-', out]);
console.log('kscreen-audio-mac compilado.');
