import { NativePreview } from './native-preview.js';

const HEADER_BYTES = 20;
const MAX_ACCESS_UNIT = 16 * 1024 * 1024;
const LAYER_BITRATES = [0, 1_000_000, 3_000_000];
// What the lower layers declare to the browser. Chromium fills every lower layer up to its
// target before the original gets anything, and turns the original off when the rest doesn't
// reach its minimum: with 1 + 3 Mbps declared, a 5–6 Mbps upload left the original at ~1.2 Mbps
// and dropped viewers to the 720p layer whenever it dipped. Declared small, the browser gives
// almost everything to the original's RID; the helper splits the total itself (splitLayers).
export const NATIVE_LAYER_DECLARED = [0, 150_000, 300_000];
// Share of the total upload each lower layer takes (capped by LAYER_BITRATES).
const LAYER_SHARES = [0, 0.08, 0.2];
const SFU_START_BITRATE = 4_000_000;

// Share of the upload each lower layer takes while the original is paused (see splitLayers).
const PAUSED_LAYER_SHARES = [0, 0.25, 0.75];

// The browser's allocation for the whole publication, split with the original first.
// With dynacast the server pauses the original when nobody watches it (everyone asked for a
// lower quality). The browser then only allocates the small declared rates of the lower RIDs,
// and splitting that left the 720p layer at ~100–300 kbps, a mosaic of blocks. While it is
// paused, the total is the link's estimate and goes to the lower layers, up to their ceilings.
export function splitLayers(total, layerCount, originalActive = true) {
  const shares = originalActive ? LAYER_SHARES : PAUSED_LAYER_SHARES;
  const rates = [0];
  let lower = 0;
  for (let layer = 1; layer <= layerCount; layer++) {
    const rate = Math.max(100_000, Math.floor(Math.min(LAYER_BITRATES[layer], total * shares[layer])));
    rates.push(rate);
    lower += rate;
  }
  rates[0] = Math.max(100_000, Math.floor(total - lower));
  return rates;
}

export function isNativeHardwareEncoder(encoder) {
  return encoder === 'nvenc' || encoder === 'amf' || encoder === 'vaapi';
}

export function nativeSimulcastLayers(width, height) {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (short <= 400 || long < 480) return [];
  const layers = [];
  for (const limit of (short > 800 && long >= 960 ? [360, 720] : [360])) {
    const scale = Math.min(limit / short, 1280 / long);
    const size = [width, height].map(n => Math.floor(n * scale / 2 + 1e-9) * 2);
    if (size.some(n => n < 2) || size.every((n, i) => n === layers.at(-1)?.[i])) break;
    layers.push(size);
  }
  return layers;
}

function isH264Profile(codec, profile) {
  return /^video\/h264$/i.test(codec.mimeType)
    && /(?:^|;)\s*profile-level-id=([\da-f]{4})[\da-f]{2}\b/i.exec(codec.sdpFmtpLine || '')?.[1].toLowerCase() === profile
    && /(?:^|;)\s*packetization-mode=1\b/i.test(codec.sdpFmtpLine || '');
}

// H.264 profiles the helper can encode, lowest first. A decoder for one profile also takes the
// ones before it, so the helper encodes the lowest profile any receiver negotiated.
// Chromium on Linux (Electron included) negotiates Main at most.
const PROFILES = ['constrained-baseline', 'main', 'high'];
const PROFILE_IDC = { 42: 'constrained-baseline', '4d': 'main', 64: 'high' };

function h264Profile(codec) {
  if (!/^video\/h264$/i.test(codec?.mimeType || '')) return null;
  if (!/(?:^|;)\s*packetization-mode=1\b/i.test(codec.sdpFmtpLine || '')) return null;
  const idc = /(?:^|;)\s*profile-level-id=([\da-f]{2})[\da-f]{4}\b/i.exec(codec.sdpFmtpLine || '')?.[1].toLowerCase();
  return PROFILE_IDC[idc] || null;
}

const profileRank = (profile) => PROFILES.indexOf(profile ?? 'high');

function lowestProfile(profiles) {
  return profiles.reduce((low, profile) => (profileRank(profile) < profileRank(low) ? profile : low), 'high');
}

export function preferNativeSfuCodec(transceiver) {
  const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs || [];
  const baseline = codecs.filter(codec => isH264Profile(codec, '42e0'));
  if (!baseline.length) throw new Error('H.264 Constrained Baseline indisponível');
  transceiver.setCodecPreferences([...baseline, ...codecs.filter(codec => /\/rtx$/i.test(codec.mimeType))]);
}

function videoCodecs(sender) {
  return (sender?.getParameters().codecs || []).filter(c => !/\/(rtx|red|ulpfec|flexfec.*)$/i.test(c.mimeType));
}

export function prepareNativeSender(peer) {
  const sender = peer.transceivers?.video?.sender;
  if (!sender || peer.nativeVideo || typeof RTCRtpScriptTransform !== 'function') return;
  const entry = { sender };
  try {
    entry.worker = new Worker(new URL('./native-capture-worker.js', import.meta.url), { type: 'module' });
    // This Chromium bypasses transforms added after the sender has been created.
    sender.transform = new RTCRtpScriptTransform(entry.worker);
    entry.worker.onerror = (event) => {
      entry.error = new Error(event.message || 'worker Encoded Transform falhou');
      entry.onError?.(entry.error);
    };
  } catch (err) {
    entry.worker?.terminate();
    entry.error = err;
  }
  peer.nativeVideo = entry;
}

export class NativeCapture {
  constructor(bridge, { onError, onIncompatible, onKeyframe, onPaused, onEncoder, onSize, onLog, maxBitrate }) {
    this.bridge = bridge;
    this.onError = onError;
    // A receiver without H.264: it goes without the screen, the capture stays native.
    this.onIncompatible = onIncompatible || ((peer) => onError(new Error(`codec de "${peer.name}" incompatível com H.264`)));
    this.onKeyframe = onKeyframe;
    this.onPaused = onPaused;
    this.onEncoder = onEncoder;
    this.onSize = onSize;
    this.onLog = onLog;
    this.unknownTypes = new Set();
    this.paused = false;
    this.waitingForIdr = true;
    this.maxBitrate = maxBitrate;
    this.senders = new Map();
    this.pending = new Uint8Array();
    this.lastFrame = 0;
    this.lastIdrRequest = 0;
    this.lowerIdrRequests = new Map();
    this.lowerBitrates = new Map();
    this.layerEncoders = new Set();
    this.layerCount = 0;
    this.carrierColor = 0;
    this.profile = 'high';
    this.carrier = this.createCarrier(64, 36);
    this.stream = this.carrier.stream;
    this.track = this.carrier.track;
    if (typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function') {
      this.preview = new NativePreview(err => this.onLog('Prévia da captura nativa indisponível: ' + err.message), () => this.keyframe());
    } else {
      this.onLog('Prévia da captura nativa exige WebCodecs.');
    }
  }

  createCarrier(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    context.fillRect(0, 0, width, height);
    // One carrier frame per access unit, exactly. canvas.captureStream only hands over a frame
    // per rendering update (~vsync), so bursts of access units from the IPC lost carrier frames
    // (56 of 60 fps): the worker's queue filled up and asked for an IDR every ~2 s.
    // A track generator takes every frame written, with the helper's own timestamps.
    if (typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function') {
      const track = new MediaStreamTrackGenerator({ kind: 'video' });
      return { canvas, context, track, writer: track.writable.getWriter(), stream: new MediaStream([track]) };
    }
    const stream = canvas.captureStream(0);
    return { canvas, context, stream, track: stream.getVideoTracks()[0] };
  }

  createSfuTrack(layers) {
    this.stopSfuTrack();
    // libwebrtc caps the layer count using the input resolution.
    this.sfuCarrier = layers ? this.createCarrier(960, 540) : this.createCarrier(64, 36);
    return this.sfuCarrier.track;
  }

  stopSfuTrack(track = this.sfuCarrier?.track) {
    if (this.sfuCarrier?.track === track) this.sfuCarrier = null;
    track?.stop();
  }

  async start(settings) {
    let rejectFirst;
    const first = new Promise((resolve, reject) => {
      this.firstFrame = resolve;
      rejectFirst = reject;
    });
    // Frames can arrive while the IPC reply is still in flight.
    first.catch(() => {});
    const failed = (err) => {
      if (this.closed || this.failed) return;
      this.failed = true;
      this.failure = err;
      this.switchWait?.reject(err);
      if (this.ready) this.onError(err);
      else rejectFirst(err);
    };
    this.shareSettings = settings;
    this.profile = settings.profile || 'high';
    const result = await this.bridge.start(settings, {
      data: (chunk) => {
        if (this.closed || this.failed) return;
        try { this.read(chunk); } catch (err) { failed(err); }
      },
      reset: () => this.resetSource(),
      ended: (code) => failed(new Error(`helper terminou (${code ?? 'sem código'})`))
    });
    if (result.cancelled) return null;
    if (result.error) throw new Error(result.error);
    // A camera only the browser can open: no helper was started.
    if (result.camera) return result;
    this.allowSoftware = result.allowSoftware === true;
    this.simulcastSupported = result.simulcast === true;
    this.checkEncoder();
    const timeout = setTimeout(() => rejectFirst(new Error('helper sem quadros')), 6000);
    try { await first; } finally { clearTimeout(timeout); }
    if (this.failure) throw this.failure;
    this.checkEncoder();
    this.ready = true;
    this.statsTimer = setInterval(() => this.updateBitrate(), 1000);
    return result;
  }

  async switchSource(settings) {
    if (this.closed || this.switchWait) return null;
    let resolve, reject;
    const first = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    first.catch(() => {});
    this.switchWait = { resolve, reject };
    try {
      this.shareSettings = settings;
      const result = await this.bridge.switchSource({ ...settings, profile: this.profile });
      if (result.cancelled) return null;
      if (result.error) throw new Error(result.error);
      if (result.camera) return result;
      const timer = setTimeout(() => {
        const err = new Error('helper sem quadros após trocar a fonte');
        reject(err);
        if (!this.closed) this.onError(err);
      }, 6000);
      try { await first; } finally { clearTimeout(timer); }
      if (this.failure) throw this.failure;
      if (this.closed) return null;
      return result;
    } finally {
      this.switchWait = null;
    }
  }

  resetSource() {
    this.pending = new Uint8Array();
    this.encoder = null;
    this.avcProfile = null;
    this.lastIdrRequest = 0;
    this.lastBitrate = null;
    this.lowerIdrRequests?.clear();
    this.lowerBitrates?.clear();
    this.layerEncoders?.clear();
    if (this.layerCount) this.sendLayerCount();
    this.lastFrame = performance.now();
    this.firstFrame = this.switchWait?.resolve;
    this.waitingForIdr = true;
    this.preview?.reset();
    for (const { worker } of this.senders.values()) worker.postMessage({ reset: true });
    if (this.paused) {
      this.paused = false;
      this.onPaused(false);
    }
  }

  read(chunk) {
    const bytes = new Uint8Array(this.pending.length + chunk.length);
    bytes.set(this.pending);
    bytes.set(chunk, this.pending.length);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    while (bytes.length - offset >= HEADER_BYTES) {
      const size = view.getUint32(offset + 16, true);
      const type = bytes[offset];
      const layer = bytes[offset + 1];
      const flag = bytes[offset + 2];
      const timestamp = Number(view.getBigUint64(offset + 4, true));
      const width = view.getUint16(offset + 12, true);
      const height = view.getUint16(offset + 14, true);
      if (size > MAX_ACCESS_UNIT) throw new Error('mensagem grande demais no helper');
      const start = offset + HEADER_BYTES;
      const end = start + size;
      if (end > bytes.length) break;
      const data = bytes.subarray(start, end);
      const reserved = bytes[offset + 3];
      offset = end;
      if (type === 2 || type === 3) {
        if (reserved || layer > 2 || width || height || (type === 2 ? layer || size || flag > 1 : flag || !size || size > 128)) {
          throw new Error('cabeçalho de controle inválido do helper');
        }
        if (layer) {
          if (!isNativeHardwareEncoder(JSON.parse(new TextDecoder().decode(data)).encoder)) {
            throw new Error('camada do helper sem encoder de placa');
          }
          this.layerEncoders.add(layer);
          for (const { worker, layerRids } of this.senders.values()) {
            if (layerRids?.has(layer)) worker.postMessage({ reset: true, layer });
          }
          continue;
        }
        this.waitingForIdr = true;
        this.preview?.reset();
        for (const { worker } of this.senders.values()) worker.postMessage({ reset: true });
        this.lastFrame = performance.now();
        if (type === 2) {
          this.paused = flag === 1;
          this.lastIdrRequest = 0;
          this.lowerIdrRequests?.clear();
          if (this.paused) this.layerEncoders?.clear();
          else this.layerStart = performance.now();
          this.onPaused(this.paused);
          if (this.paused) {
            this.firstFrame?.();
            this.firstFrame = null;
          }
        } else {
          const { encoder, avcProfile } = JSON.parse(new TextDecoder().decode(data));
          this.encoder = encoder;
          this.avcProfile = avcProfile;
          this.checkEncoder();
          this.onEncoder?.(this.encoder);
        }
        continue;
      }
      if (type !== 1) {
        if (!this.unknownTypes.has(type)) {
          this.unknownTypes.add(type);
          this.onLog('Ignorando mensagem desconhecida do helper (' + type + ').');
        }
        continue;
      }
      if (reserved || layer > 2 || flag > 1 || !width || !height || !size || !this.encoder) {
        throw new Error('cabeçalho de vídeo inválido ou encoder ausente no helper');
      }
      const key = flag === 1;
      if (this.paused) continue;
      if (layer) {
        if (key) this.lowerIdrRequests.delete(layer);
        if (this.layerEncoders.has(layer)) this.sendFrame(data, key, layer);
        continue;
      }
      if (this.waitingForIdr && !key) continue;
      this.waitingForIdr = false;
      if (this.width !== width || this.height !== height) {
        this.width = width;
        this.height = height;
        this.onSize?.();
      }
      this.lastFrame = performance.now();
      if (key) {
        this.firstFrame?.();
        this.firstFrame = null;
        if (this.lastIdrRequest) {
          this.onKeyframe(this.lastFrame - this.lastIdrRequest);
          this.lastIdrRequest = 0;
        }
      }
      this.sendFrame(data, key, 0);
      if (this.senders.size) this.drawCarrierFrame(timestamp);
      this.preview?.submit(data, key, timestamp);
    }
    this.pending = offset === bytes.length ? new Uint8Array() : bytes.slice(offset);
  }

  sendFrame(data, key, layer) {
    for (const { worker, layerRids, profile } of this.senders.values()) {
      if (layerRids && this.avcProfile !== 'constrained-baseline') continue;
      // Until the negotiation is known and the helper encodes a profile this receiver decodes.
      if (!layerRids && (!profile || profileRank(this.avcProfile) > profileRank(profile))) continue;
      if (layer && !layerRids?.has(layer)) continue;
      const copy = data.slice().buffer;
      worker.postMessage({ layer, key, data: copy }, [copy]);
    }
  }

  sendLayerCount() {
    this.layerStart = performance.now();
    this.bridge.command({ type: 'layers', count: this.layerCount });
  }

  checkEncoder() {
    if (this.encoder && !isNativeHardwareEncoder(this.encoder) && !(this.encoder === 'software' && this.allowSoftware !== false)) {
      throw new Error('helper sem encoder de placa');
    }
  }

  drawCarrierFrame(timestamp = performance.now() * 1000) {
    // Queue the access unit first, then hand Chromium this paint.
    this.carrierColor = (this.carrierColor + 1) & 255;
    // Microseconds, always increasing: a new source may restart the helper's clock, and the
    // encoder drops frames that go back in time.
    const last = this.carrierTime ?? -Infinity;
    if (timestamp + (this.carrierOffset || 0) <= last) this.carrierOffset = last + 16_667 - timestamp;
    this.carrierTime = timestamp + (this.carrierOffset || 0);
    this.paintCarrier(this.carrier, this.carrierTime);
    if (this.sfuCarrier) this.paintCarrier(this.sfuCarrier, this.carrierTime);
  }

  paintCarrier({ canvas, context, track, writer }, timestamp) {
    if (!writer) track.requestFrame();
    context.fillStyle = 'rgb(' + this.carrierColor + ', 0, 0)';
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (!writer || track.readyState === 'ended') return;
    // The generator closes the frame once it is written.
    writer.write(new VideoFrame(canvas, { timestamp })).catch(() => { /* track stopped */ });
  }

  keyframe(layer = 0) {
    const now = performance.now();
    const last = layer ? this.lowerIdrRequests.get(layer) : this.lastIdrRequest;
    if (last && now - last < 200) return;
    if (layer) this.lowerIdrRequests.set(layer, now);
    else this.lastIdrRequest = now;
    this.bridge.command({ type: 'keyframe', layer });
  }

  // The profile a peer negotiated: null when it has no H.264 the helper can feed,
  // undefined while nothing is negotiated yet.
  senderProfile(sender) {
    const codecs = videoCodecs(sender);
    return codecs.length ? h264Profile(codecs[0]) : undefined;
  }

  codecCompatible(sender) {
    return this.senderProfile(sender) !== null;
  }

  // The lowest profile among these senders, for the helper's first start.
  profileFor(senders) {
    return lowestProfile(senders.map(sender => this.senderProfile(sender)).filter(Boolean));
  }

  updateProfile() {
    if (this.closed) return;
    const profiles = [...this.senders.values()]
      .filter(entry => !entry.layerRids && entry.profile).map(entry => entry.profile);
    if (!profiles.length) return;
    const profile = lowestProfile(profiles);
    if (profile === this.profile) return;
    this.onLog(`Captura nativa: H.264 ${profile} para todos conseguirem decodificar.`);
    this.profile = profile;
    this.lastBitrate = this.lastBitrate || this.maxBitrate();
    this.bridge.command({ type: 'start', ...this.shareSettings, bitrate: this.lastBitrate, profile });
  }

  attach(peer, watched, lowerLayers = 0) {
    if (this.closed) return false;
    const sender = peer.transceivers?.video?.sender;
    if (!sender) return false;
    if (!watched) {
      this.detach(peer);
      return true;
    }
    const codecs = videoCodecs(sender);
    // Empty before the first negotiation (LiveKit creates the sender first): learned later.
    const negotiated = codecs.length ? h264Profile(codecs[0]) : undefined;
    if (negotiated === null && !lowerLayers) {
      this.detach(peer);
      this.onIncompatible(peer);
      return false;
    }
    if (negotiated === null || (lowerLayers && negotiated && negotiated !== 'constrained-baseline')) {
      this.onError(new Error(`codec de "${peer.name}" incompatível com H.264`));
      return false;
    }
    const profile = negotiated || (lowerLayers ? 'constrained-baseline' : null);
    const payloads = codecs.filter(codec => h264Profile(codec) === profile).map(c => c.payloadType);
    if (this.senders.has(peer)) {
      const entry = this.senders.get(peer);
      if (profile) {
        clearInterval(entry.profileTimer);
        entry.profile = profile;
        entry.worker.postMessage({ payloads });
        this.updateProfile();
      }
      return true;
    }
    const entry = peer.nativeVideo;
    if (!entry || entry.error) {
      this.onError(entry?.error || new Error('sender sem Encoded Transform'));
      return false;
    }
    const { worker } = entry;
    if (lowerLayers) {
      const encodings = sender.getParameters().encodings;
      if (encodings.length !== lowerLayers + 1 || encodings.some(e => !e.rid)) {
        this.onError(new Error('sender do LiveKit sem RIDs de simulcast'));
        return false;
      }
      entry.layerRids = new Map(encodings.map(({ rid }, index) => [index === lowerLayers ? 0 : index + 1, rid]));
      this.layerCount = lowerLayers;
      this.setBitrate(Math.min(this.lastBitrate || this.maxBitrate(), SFU_START_BITRATE));
      this.sendLayerCount();
    }
    this.senders.set(peer, entry);
    entry.onError = this.onError;
    entry.profile = profile;
    clearInterval(entry.profileTimer);
    if (!profile) entry.profileTimer = setInterval(() => this.learnProfile(peer, entry), 100);
    worker.onmessage = ({ data }) => {
      if (data.type === 'keyframe') this.keyframe(data.layer);
      else if (data.type === 'carrier-keyframe') {
        const params = sender.getParameters();
        if (!params.encodings?.length || !sender.track) return;
        // This Chromium supports keyFrame through setParameters on the sender.
        const rid = entry.layerRids?.get(data.layer);
        const encodingOptions = params.encodings.map(encoding => ({ keyFrame: !rid || encoding.rid === rid }));
        sender.setParameters(params, { encodingOptions }).catch(() => {
          // A concurrent encoding update can invalidate the transaction. The worker retries.
        });
      } else if (data.type === 'error') this.onError(new Error(data.message));
    };
    worker.postMessage({ active: true, payloads, simulcast: !!entry.layerRids });
    if (entry.layerRids) entry.statsTimer = setInterval(() => this.learnSsrcs(entry), 200);
    this.updateProfile();
    return true;
  }

  learnProfile(peer, entry) {
    const codecs = videoCodecs(entry.sender);
    if (!codecs.length || this.senders.get(peer) !== entry) return;
    clearInterval(entry.profileTimer);
    const profile = h264Profile(codecs[0]);
    if (!profile) {
      this.detach(peer);
      this.onIncompatible(peer);
      return;
    }
    entry.profile = profile;
    entry.worker.postMessage({ payloads: codecs.filter(codec => h264Profile(codec) === profile).map(c => c.payloadType) });
    this.updateProfile();
  }

  detach(peer) {
    const entry = this.senders.get(peer);
    if (!entry) return;
    this.senders.delete(peer);
    clearInterval(entry.profileTimer);
    if (entry.layerRids) {
      clearInterval(entry.statsTimer);
      entry.layerRids = null;
      this.layerCount = 0;
      this.layerEncoders.clear();
      this.lowerBitrates.clear();
      this.lowerIdrRequests.clear();
      if (!this.closed) this.sendLayerCount();
    }
    entry.onError = null;
    entry.worker.onmessage = null;
    entry.worker.postMessage({ active: false });
    this.updateProfile();
  }

  configure(settings) {
    this.shareSettings = settings;
    this.lastBitrate = this.maxBitrate();
    this.bridge.command({ type: 'start', ...settings, bitrate: this.lastBitrate, profile: this.profile });
  }

  async learnSsrcs(entry) {
    const report = await entry.sender.getStats().catch(() => null);
    this.updateSsrcs(entry, report);
  }

  updateSsrcs(entry, report) {
    if (!report || !entry.layerRids) return;
    const ssrcLayers = [];
    for (const stat of report.values()) {
      if (stat.type !== 'outbound-rtp' || stat.kind !== 'video') continue;
      for (const [layer, rid] of entry.layerRids) {
        if (stat.rid === rid) ssrcLayers.push([stat.ssrc, layer]);
      }
    }
    if (ssrcLayers.length === entry.layerRids.size) clearInterval(entry.statsTimer);
    const mapping = JSON.stringify(ssrcLayers.sort((a, b) => a[1] - b[1]));
    if (mapping === entry.ssrcMapping) return;
    entry.ssrcMapping = mapping;
    entry.worker.postMessage({ ssrcLayers });
  }

  async updateBitrate() {
    if (!this.paused && performance.now() - this.lastFrame > 4000) {
      this.onError(new Error('helper deixou de entregar quadros'));
      return;
    }
    if (!this.paused && this.layerCount > this.layerEncoders.size && performance.now() - this.layerStart > 4000) {
      this.onError(new Error('helper não entregou as camadas de simulcast'));
      return;
    }
    const entries = [...this.senders.values()];
    const reports = await Promise.all(entries.map(({ sender }) => sender.getStats().catch(() => null)));
    if (this.closed) return;
    const targets = [[]];
    // The layered (LiveKit) publication's allocation, summed over its RIDs (see splitLayers).
    let layeredTotal = 0;
    let originalActive = false;
    let available = 0;
    reports.forEach((report, index) => {
      const entry = entries[index];
      if (!entry.onError) return;
      this.updateSsrcs(entry, report);
      const { layerRids } = entry;
      for (const stat of report?.values() || []) {
        if (layerRids && stat.type === 'candidate-pair' && stat.nominated && stat.availableOutgoingBitrate > 0) {
          available = Math.max(available, stat.availableOutgoingBitrate);
        }
        if (stat.type !== 'outbound-rtp' || stat.kind !== 'video' || stat.active === false) continue;
        const codec = report.get(stat.codecId);
        if (codec && entry.profile && h264Profile(codec) !== entry.profile) {
          this.onError(new Error('codec do carrier incompatível com a captura nativa'));
          return;
        }
        if (!(stat.targetBitrate > 0)) continue;
        if (!layerRids) targets[0].push(stat.targetBitrate);
        else for (const rid of layerRids.values()) {
          if (stat.rid !== rid) continue;
          layeredTotal += stat.targetBitrate;
          if (rid === layerRids.get(0)) originalActive = true;
        }
      }
    });
    const total = originalActive || !available ? layeredTotal : Math.max(layeredTotal, available);
    const split = this.layerCount && total > 0 ? splitLayers(total, this.layerCount, originalActive) : null;
    // Paused original: its frames are dropped, so it keeps a moderate rate for when it resumes.
    if (split && !originalActive) targets[0].push(Math.min(this.lastBitrate || SFU_START_BITRATE, SFU_START_BITRATE));
    else if (split) targets[0].push(split[0]);
    else if (this.layerCount) {
      // No allocation yet. Keep the next IDR small until one arrives.
      targets[0].push(Math.min(this.lastBitrate || SFU_START_BITRATE, SFU_START_BITRATE));
    }
    this.setBitrate(Math.max(100_000, Math.floor(Math.min(this.maxBitrate(), ...targets[0]))));
    for (let layer = 1; layer <= this.layerCount; layer++) {
      const rate = split ? split[layer] : LAYER_BITRATES[layer] / 4;
      if (this.lowerBitrates.get(layer) === rate) continue;
      this.lowerBitrates.set(layer, rate);
      this.bridge.command({ type: 'bitrate', layer, bitrate: rate });
    }
  }

  setBitrate(bitrate) {
    if (bitrate === this.lastBitrate) return;
    this.lastBitrate = bitrate;
    this.bridge.command({ type: 'bitrate', bitrate });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.switchWait?.reject(new DOMException("Captura encerrada.", "AbortError"));
    this.preview?.close();
    clearInterval(this.statsTimer);
    for (const peer of this.senders.keys()) this.detach(peer);
    this.track.stop();
    this.stopSfuTrack();
    this.bridge.stop();
  }
}
