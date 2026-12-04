import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeCapture } from '../src/native-capture.js';

function message(type, { flag = 0, width = 0, height = 0, body = [] } = {}) {
  const bytes = Buffer.alloc(20 + body.length);
  bytes[0] = type;
  bytes[2] = flag;
  bytes.writeUInt16LE(width, 12);
  bytes.writeUInt16LE(height, 14);
  bytes.writeUInt32LE(body.length, 16);
  bytes.set(body, 20);
  return bytes;
}

function reader(overrides = {}) {
  return Object.assign(Object.create(NativeCapture.prototype), {
    pending: new Uint8Array(),
    allowSoftware: false,
    waitingForIdr: true,
    unknownTypes: new Set(),
    senders: new Map(),
    onPaused() {},
    onLog() {},
    ...overrides
  });
}

test('native capture reads encoder, pause and IDR across IPC chunks', () => {
  const pauses = [];
  const sent = [];
  const logs = [];
  const capture = reader({
    senders: new Map([[0, { worker: { postMessage: data => sent.push(data) } }]]),
    drawCarrierFrame() {},
    onPaused: value => pauses.push(value),
    onLog: value => logs.push(value)
  });
  const codec = message(3, { body: Buffer.from('{"encoder":"amf"}') });
  const unknown = message(19, { body: [0xff] });
  const delta = message(1, { width: 640, height: 480, body: [0, 0, 1, 1] });
  const idr = message(1, { flag: 1, width: 640, height: 480, body: [0, 0, 1, 5] });
  capture.read(codec.subarray(0, 22));
  capture.read(Buffer.concat([codec.subarray(22), unknown, unknown, idr, message(2, { flag: 1 }), idr, message(2), delta, idr]));
  assert.deepEqual(pauses, [true, false]);
  assert.equal(logs.length, 1);
  assert.equal(sent.filter(data => data.key).length, 2);
  assert.equal(capture.encoder, 'amf');
  assert.equal(capture.waitingForIdr, false);
});

test('native capture permits Media Foundation software only in the test mode', () => {
  const packet = message(3, { body: Buffer.from('{"encoder":"software"}') });
  assert.throws(() => reader().read(packet), /encoder de placa/);
  const capture = reader({ allowSoftware: true });
  capture.read(packet);
  assert.equal(capture.encoder, 'software');
});
