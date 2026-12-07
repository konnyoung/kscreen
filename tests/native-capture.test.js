import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { NativeCapture, nativeSimulcastLayers, splitLayers } from '../src/native-capture.js';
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
    senders: new Map([[0, { profile: 'high', worker: { postMessage: data => sent.push(data) } }]]),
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
      ['mesh', { profile: 'high', worker: { postMessage: data => mesh.push(data) } }],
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

test('native capture encodes the lowest H.264 profile its receivers negotiated', () => {
  const codec = (profileLevelId, mode = 1) => ({
    mimeType: 'video/H264', payloadType: 100,
    sdpFmtpLine: `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profileLevelId}`
  });
  const sender = (...codecs) => ({ getParameters: () => ({ codecs }) });
  const commands = [];
  const capture = Object.create(NativeCapture.prototype);
  Object.assign(capture, {
    profile: 'high', senders: new Map(), shareSettings: { resolution: '1080', fps: 60 },
    bridge: { command: c => commands.push(c) }, onLog: () => {}, maxBitrate: () => 8_000_000
  });

  assert.equal(capture.senderProfile(sender(codec('640034'))), 'high');
  assert.equal(capture.senderProfile(sender(codec('4d001f'))), 'main');
  assert.equal(capture.senderProfile(sender(codec('42e01f'))), 'constrained-baseline');
  assert.equal(capture.senderProfile(sender(codec('640034', 0))), null);
  assert.equal(capture.senderProfile(sender({ mimeType: 'video/VP8' })), null);
  assert.equal(capture.senderProfile(sender()), undefined);
  assert.equal(capture.profileFor([sender(codec('640034')), sender(codec('4d001f')), sender()]), 'main');
  assert.equal(capture.profileFor([]), 'high');

  // A Linux viewer (Main at most) joins: the helper re-encodes in Main, then back in High.
  capture.senders.set('a', { profile: 'high' });
  capture.updateProfile();
  assert.equal(commands.length, 0);
  capture.senders.set('b', { profile: 'main' });
  capture.updateProfile();
  assert.deepEqual(commands.pop(), { type: 'start', resolution: '1080', fps: 60, bitrate: 8_000_000, profile: 'main' });
  capture.senders.delete('b');
  capture.updateProfile();
  assert.equal(commands.pop().profile, 'high');
  // Simulcast senders are fed the Constrained Baseline layers and do not count.
  capture.senders.set('c', { profile: 'constrained-baseline', layerRids: new Map() });
  capture.updateProfile();
  assert.equal(commands.length, 0);
});

test('a sender negotiated after attach gets frames only once its profile is known', () => {
  const sent = [];
  const commands = [];
  let codecs = [];
  const capture = reader({
    senders: new Map(),
    drawCarrierFrame() {},
    bridge: { command: c => commands.push(c) },
    shareSettings: { resolution: '1080', fps: 60 },
    profile: 'high',
    maxBitrate: () => 8_000_000
  });
  const peer = { name: 'LiveKit' };
  const entry = { sender: { getParameters: () => ({ codecs }) }, worker: { postMessage: data => sent.push(data) } };
  capture.senders.set(peer, entry);
  entry.profile = null;
  const idr = message(1, { width: 640, height: 360, flag: 1, body: [0, 0, 1, 5] });
  capture.read(Buffer.concat([message(3, { body: Buffer.from('{"encoder":"nvenc","avcProfile":"high"}') }), idr]));
  assert.equal(sent.filter(x => x.data).length, 0);
  capture.learnProfile(peer, entry);
  assert.equal(entry.profile, null);
  codecs = [{ mimeType: 'video/H264', payloadType: 102, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' }];
  capture.learnProfile(peer, entry);
  assert.equal(entry.profile, 'constrained-baseline');
  assert.deepEqual(sent.at(-1), { payloads: [102] });
  assert.equal(commands.at(-1).profile, 'constrained-baseline');
});

test('a viewer without H.264 is left out without failing the native capture', () => {
  const errors = [];
  const incompatible = [];
  const capture = reader({
    onError: err => errors.push(err),
    onIncompatible: peer => incompatible.push(peer.name)
  });
  const vp8 = { getParameters: () => ({ codecs: [{ mimeType: 'video/VP8', payloadType: 96 }] }) };
  const peer = { name: 'Firefox', transceivers: { video: { sender: vp8 } }, nativeVideo: { worker: {} } };
  assert.equal(capture.attach(peer, true), false);
  assert.deepEqual(incompatible, ['Firefox']);
  assert.equal(errors.length, 0);
  assert.equal(capture.senders.size, 0);
});

test('SFU layers: the browser allocation goes to the original first', async () => {
  assert.deepEqual(splitLayers(6_000_000, 2), [4_320_000, 480_000, 1_200_000]);
  assert.deepEqual(splitLayers(20_000_000, 2), [16_000_000, 1_000_000, 3_000_000]);
  assert.deepEqual(splitLayers(1_000_000, 1), [900_000, 100_000]);

  const commands = [];
  const stats = [
    { type: 'outbound-rtp', kind: 'video', rid: 'q', targetBitrate: 150_000 },
    { type: 'outbound-rtp', kind: 'video', rid: 'h', targetBitrate: 300_000 },
    { type: 'outbound-rtp', kind: 'video', rid: 'f', targetBitrate: 5_550_000 }
  ];
  const report = new Map(stats.map((stat, i) => [i, stat]));
  const capture = reader({
    paused: true,
    closed: false,
    layerCount: 2,
    lowerBitrates: new Map(),
    maxBitrate: () => 20_000_000,
    bridge: { command: command => commands.push(command) },
    senders: new Map([['sfu', {
      onError() {}, profile: 'constrained-baseline',
      layerRids: new Map([[1, 'q'], [2, 'h'], [0, 'f']]),
      sender: { getStats: async () => report }
    }]])
  });
  capture.updateSsrcs = () => {};
  await capture.updateBitrate();
  assert.deepEqual(commands, [
    { type: 'bitrate', bitrate: 4_320_000 },
    { type: 'bitrate', layer: 1, bitrate: 480_000 },
    { type: 'bitrate', layer: 2, bitrate: 1_200_000 }
  ]);
});

test('SFU layers: with the original paused (nobody watches it) the link goes to the lower layers', async () => {
  assert.deepEqual(splitLayers(6_000_000, 2, false).slice(1), [1_000_000, 3_000_000]);

  const commands = [];
  const stats = [
    { type: 'candidate-pair', nominated: true, availableOutgoingBitrate: 4_000_000 },
    { type: 'outbound-rtp', kind: 'video', rid: 'q', targetBitrate: 150_000 },
    { type: 'outbound-rtp', kind: 'video', rid: 'h', targetBitrate: 300_000 },
    { type: 'outbound-rtp', kind: 'video', rid: 'f', active: false }
  ];
  const report = new Map(stats.map((stat, i) => [i, stat]));
  const capture = reader({
    paused: true,
    closed: false,
    layerCount: 2,
    lastBitrate: 8_000_000,
    lowerBitrates: new Map(),
    maxBitrate: () => 20_000_000,
    bridge: { command: command => commands.push(command) },
    senders: new Map([['sfu', {
      onError() {}, profile: 'constrained-baseline',
      layerRids: new Map([[1, 'q'], [2, 'h'], [0, 'f']]),
      sender: { getStats: async () => report }
    }]])
  });
  capture.updateSsrcs = () => {};
  await capture.updateBitrate();
  assert.deepEqual(commands, [
    { type: 'bitrate', bitrate: 4_000_000 },
    { type: 'bitrate', layer: 1, bitrate: 1_000_000 },
    { type: 'bitrate', layer: 2, bitrate: 3_000_000 }
  ]);
});

test('the viewer stats report native and standard capture through the control channel and room state', async () => {
  const stream = { getAudioTracks: () => [] };
  const sender = Object.assign(Object.create(KScreenEngine.prototype), {
    localStream: stream,
    nativeCapture: { stream },
    watching: new Set()
  });
  const peer = { id: 'streamer', isStreaming: true, micMuted: false, deafened: false, watching: new Set() };
  const viewer = Object.assign(Object.create(KScreenEngine.prototype), {
    peers: new Map([[peer.id, peer]]),
    notifyPeersUpdate() {},
    nerdReports: async () => ({})
  });

  const channel = {};
  viewer.setupDataChannel(peer, channel);
  channel.onmessage({ data: JSON.stringify(sender.screenStatus()) });
  assert.equal((await viewer.nerdStats(peer.id)).native, true);
  assert.equal(sender.localState().n, true);

  sender.localStream = { ...stream };
  channel.onmessage({ data: JSON.stringify(sender.screenStatus()) });
  assert.equal((await viewer.nerdStats(peer.id)).native, false);

  viewer.applyServerState(peer, { ...sender.localState(), n: true });
  assert.equal((await viewer.nerdStats(peer.id)).native, true);
  viewer.applyServerState(peer, { ...sender.localState(), n: undefined });
  assert.equal((await viewer.nerdStats(peer.id)).native, null);
});
