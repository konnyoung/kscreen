'use strict';

const fs = require('node:fs');
const path = require('node:path');

const dist = path.resolve(__dirname, '../../dist');
const output = path.resolve(__dirname, '../release/sfu-test/win-unpacked/resources/test-frontend');
fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(path.join(dist, 'index.html'), path.join(output, 'index.html'));
fs.cpSync(path.join(dist, 'assets'), path.join(output, 'assets'), { recursive: true });
