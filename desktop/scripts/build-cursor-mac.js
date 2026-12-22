'use strict';
// Compiles native/kscreen-cursor-mac.node (universal: Intel + Apple Silicon) with the clang of the
// Command Line Tools (`xcode-select --install`).
const { execFileSync } = require('node:child_process');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.log('kscreen-cursor-mac: só compila no macOS; pulando.');
  process.exit(0);
}
const dir = path.join(__dirname, '..', 'native');
const out = path.join(dir, 'kscreen-cursor-mac.node');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
run('clang', ['-O2', '-Wall', '-fobjc-arc', '-fvisibility=hidden', '-arch', 'x86_64', '-arch', 'arm64', '-mmacosx-version-min=13.0',
  '-bundle', '-framework', 'AppKit', '-o', out, path.join(dir, 'kscreen-cursor.m')]);
run('codesign', ['--force', '--sign', '-', out]);
console.log('kscreen-cursor-mac compilado.');
