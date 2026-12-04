import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { NativeCapture, nativeSimulcastLayers } from '../src/native-capture.js';
import { avcCodec } from '../src/native-preview.js';
import { KScreenEngine } from '../src/sfu-engine.js';

function message(type, { layer = 0, flag = 0, width = 0, height = 0, body = [] } = {}) {
  const bytes = Buffer.alloc(20 + body.length);
  bytes[0] = type;
  bytes[1] = layer;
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
    lowerIdrRequests: new Map(),
    layerEncoders: new Set(),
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

test('NVENC is accepted for the original stream and the SFU layers', () => {
  const capture = reader();
  const encoder = layer => message(3, { layer, body: Buffer.from('{"encoder":"nvenc"}') });
  capture.read(encoder(0));
  capture.read(encoder(1));
  capture.read(encoder(2));
  assert.equal(capture.encoder, 'nvenc');
  assert.deepEqual([...capture.layerEncoders], [1, 2]);
});

test('a source change discards an incomplete access unit from the previous helper', () => {
  const capture = reader({ encoder: 'amf' });
  const old = message(1, { width: 640, height: 480, body: [0, 0, 1, 1] });
  capture.read(old.subarray(0, 21));
  capture.resetSource();
  capture.read(message(3, { body: Buffer.from('{"encoder":"amf"}') }));
  capture.read(message(1, { flag: 1, width: 1280, height: 720, body: [0, 0, 1, 5] }));
  assert.equal(capture.width, 1280);
  assert.equal(capture.height, 720);
  assert.equal(capture.pending.length, 0);
});

test('the local decoder gets the AVC codec from an Annex B SPS', () => {
  assert.equal(avcCodec(Uint8Array.of(0, 0, 0, 1, 9, 0x10, 0, 0, 1, 0x67, 0x64, 0, 52)), 'avc1.640034');
  assert.equal(avcCodec(Uint8Array.of(0, 0, 1, 0x65, 1, 2, 3)), null);
});

test('the native ladder keeps both smaller rungs within level 3.1', () => {
  assert.deepEqual(nativeSimulcastLayers(3440, 1440), [[860, 360], [1280, 534]]);
  assert.deepEqual(nativeSimulcastLayers(720, 1280), [[360, 640]]);
  assert.deepEqual(nativeSimulcastLayers(640, 360), []);
  for (const [width, height] of nativeSimulcastLayers(1080, 1920)) {
    assert.ok(Math.ceil(width / 16) * Math.ceil(height / 16) <= 3600);
  }
});

test('only the SFU sender receives lower layers and only with the negotiated profile', () => {
  const mesh = [];
  const sfu = [];
  const layerRids = new Map([[1, 'q'], [0, 'h']]);
  const capture = reader({
    senders: new Map([
      ['mesh', { worker: { postMessage: data => mesh.push(data) } }],
      ['sfu', { worker: { postMessage: data => sfu.push(data) }, layerRids }]
    ]),
    drawCarrierFrame() {}
  });
  const encoder = (layer, avcProfile) => message(3, { layer, body: Buffer.from(JSON.stringify({ encoder: 'amf', avcProfile })) });
  const idr = layer => message(1, { layer, width: 640, height: 360, flag: 1, body: [0, 0, 1, 5] });
  capture.read(Buffer.concat([encoder(0, 'high'), idr(0), encoder(0, 'constrained-baseline'),
    encoder(1, 'constrained-baseline'), idr(1), idr(0)]));
  assert.deepEqual(mesh.filter(x => x.key).map(x => x.layer), [0, 0]);
  assert.deepEqual(sfu.filter(x => x.key).map(x => x.layer), [1, 0]);
});

test('the transform keeps keyframes and access units isolated by simulcast SSRC', () => {
  let transform;
  const commands = [];
  const self = { postMessage: data => commands.push(data) };
  const worker = readFileSync(new URL('../src/native-capture-worker.js', import.meta.url), 'utf8');
  runInNewContext(worker, {
    self,
    performance,
    TransformStream: class { constructor(options) { transform = options.transform; } }
  });
  self.onrtctransform({ transformer: {
    readable: { pipeThrough: () => ({ pipeTo: () => Promise.resolve() }) }
  } });
  const post = data => self.onmessage({ data });
  post({ active: true, simulcast: true });
  post({ ssrcLayers: [[101, 1], [202, 0]] });
  post({ layer: 0, key: true, data: 'high' });
  post({ layer: 1, key: true, data: 'low' });
  const sent = [];
  const carrier = (ssrc, type) => transform({
    type, getMetadata: () => ({ synchronizationSource: ssrc, mimeType: 'video/H264' })
  }, { enqueue: frame => sent.push(frame.data) });
  carrier(303, 'key');
  carrier(101, 'delta');
  carrier(202, 'key');
  carrier(101, 'key');
  assert.deepEqual(sent, ['high', 'low']);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, 'carrier-keyframe');
  assert.equal(commands[0].layer, 1);
});


test('LiveKit publication timeout retries with a fresh native carrier and one layer', async () => {
  const attempts = [];
  const stopped = [];
  const capture = {
    createSfuTrack: layers => ({ layers }),
    stopSfuTrack: track => stopped.push(track),
    simulcastSupported: true,
    encoder: 'amf',
    width: 3440,
    height: 1440
  };
  const room = {
    state: 'connected',
    localParticipant: {
      async publishTrack(track) {
        attempts.push(track);
        if (attempts.length === 1) {
          throw Object.assign(new Error('publication of local track timed out, no response from server'), { reason: 5 });
        }
      }
    }
  };
  const engine = Object.assign(Object.create(KScreenEngine.prototype), {
    nativeCapture: capture,
    sfu: { room, lk: { Track: { Source: { ScreenShare: 'screen_share' } }, ConnectionErrorReason: { Timeout: 5 } } },
    sfuNativeTrack: track => track,
    sfuPublishOptions: () => ({}),
    fallbackNativeCapture: error => assert.fail(error.message),
    log() {}
  });
  assert.equal(await engine.sfuPublishNative(room, capture, [[860, 360], [1280, 534]]), true);
  assert.deepEqual(attempts.map(track => track.layers), [2, 0]);
  assert.notEqual(attempts[0], attempts[1]);
  assert.deepEqual(stopped, [attempts[0]]);
  assert.deepEqual(engine.sfuNativeLayers(capture), []);
});
