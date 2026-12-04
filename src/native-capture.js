import { NativePreview } from './native-preview.js';

const HEADER_BYTES = 20;
const MAX_ACCESS_UNIT = 16 * 1024 * 1024;

function isHighH264(codec) {
  return /^video\/h264$/i.test(codec.mimeType)
    && /(?:^|;)\s*profile-level-id=6400[\da-f]{2}\b/i.test(codec.sdpFmtpLine || '')
    && /(?:^|;)\s*packetization-mode=1\b/i.test(codec.sdpFmtpLine || '');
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
  constructor(bridge, { onError, onKeyframe, onPaused, onEncoder, onSize, onLog, maxBitrate }) {
    this.bridge = bridge;
    this.onError = onError;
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
    this.carrierColor = 0;
    this.canvas = document.createElement('canvas');
    this.canvas.width = 64;
    this.canvas.height = 36;
    this.context = this.canvas.getContext('2d', { alpha: false });
    this.context.fillRect(0, 0, 64, 36);
    this.stream = this.canvas.captureStream(0);
    this.track = this.stream.getVideoTracks()[0];
    if (typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function') {
      this.preview = new NativePreview(err => this.onLog('Prévia da captura nativa indisponível: ' + err.message), () => this.keyframe());
    } else {
      this.onLog('Prévia da captura nativa exige WebCodecs.');
    }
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
    this.allowSoftware = result.allowSoftware === true;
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
      const result = await this.bridge.switchSource(settings);
      if (result.cancelled) return null;
      if (result.error) throw new Error(result.error);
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
    this.lastIdrRequest = 0;
    this.lastBitrate = null;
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
      const flag = bytes[offset + 2];
      const timestamp = Number(view.getBigUint64(offset + 4, true));
      const width = view.getUint16(offset + 12, true);
      const height = view.getUint16(offset + 14, true);
      if (size > MAX_ACCESS_UNIT) throw new Error('mensagem grande demais no helper');
      const start = offset + HEADER_BYTES;
      const end = start + size;
      if (end > bytes.length) break;
      const data = bytes.subarray(start, end);
      const reserved = bytes[offset + 1] || bytes[offset + 3];
      offset = end;
      if (type === 2 || type === 3) {
        if (reserved || width || height || (type === 2 ? size || flag > 1 : flag || !size || size > 128)) {
          throw new Error('cabeçalho de controle inválido do helper');
        }
        this.waitingForIdr = true;
        this.preview?.reset();
        for (const { worker } of this.senders.values()) worker.postMessage({ reset: true });
        this.lastFrame = performance.now();
        if (type === 2) {
          this.paused = flag === 1;
          this.lastIdrRequest = 0;
          this.onPaused(this.paused);
          if (this.paused) {
            this.firstFrame?.();
            this.firstFrame = null;
          }
        } else {
          this.encoder = JSON.parse(new TextDecoder().decode(data)).encoder;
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
      if (reserved || flag > 1 || !width || !height || !size || !this.encoder) {
        throw new Error('cabeçalho de vídeo inválido ou encoder ausente no helper');
      }
      const key = flag === 1;
      if (this.paused || (this.waitingForIdr && !key)) continue;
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
      for (const { worker } of this.senders.values()) {
        const copy = data.slice().buffer;
        worker.postMessage({ key, data: copy }, [copy]);
      }
      if (this.senders.size) this.drawCarrierFrame();
      this.preview?.submit(data, key, timestamp);
    }
    this.pending = offset === bytes.length ? new Uint8Array() : bytes.slice(offset);
  }

  checkEncoder() {
    if (this.encoder && this.encoder !== 'amf' && !(this.encoder === 'software' && this.allowSoftware !== false)) {
      throw new Error('helper sem encoder de placa');
    }
  }

  drawCarrierFrame() {
    // Queue the access unit first, then ask Chromium to capture this paint.
    this.carrierColor = (this.carrierColor + 1) & 255;
    this.track.requestFrame();
    this.context.fillStyle = 'rgb(' + this.carrierColor + ', 0, 0)';
    this.context.fillRect(0, 0, 64, 36);
  }

  keyframe() {
    const now = performance.now();
    if (this.lastIdrRequest && now - this.lastIdrRequest < 200) return;
    this.lastIdrRequest = now;
    this.bridge.command({ type: 'keyframe' });
  }

  codecCompatible(sender) {
    const codecs = videoCodecs(sender);
    return !codecs.length || isHighH264(codecs[0]);
  }

  attach(peer, watched) {
    if (this.closed) return false;
    const sender = peer.transceivers?.video?.sender;
    if (!sender) return false;
    if (!watched) {
      this.detach(peer);
      return true;
    }
    if (!this.codecCompatible(sender)) {
      this.onError(new Error(`codec de "${peer.name}" incompatível com H.264 High`));
      return false;
    }
    const payloads = videoCodecs(sender).filter(isHighH264).map(c => c.payloadType);
    if (this.senders.has(peer)) {
      this.senders.get(peer).worker.postMessage({ payloads });
      return true;
    }
    const entry = peer.nativeVideo;
    if (!entry || entry.error) {
      this.onError(entry?.error || new Error('sender sem Encoded Transform'));
      return false;
    }
    const { worker } = entry;
    this.senders.set(peer, entry);
    entry.onError = this.onError;
    worker.onmessage = ({ data }) => {
      if (data.type === 'keyframe') this.keyframe();
      else if (data.type === 'carrier-keyframe') {
        const params = sender.getParameters();
        if (!params.encodings?.length || sender.track !== this.track) return;
        // This Chromium supports keyFrame through setParameters on the sender.
        const encodingOptions = params.encodings.map(() => ({ keyFrame: true }));
        sender.setParameters(params, { encodingOptions }).catch(() => {
          // A concurrent encoding update can invalidate the transaction. The worker retries.
        });
      } else if (data.type === 'error') this.onError(new Error(data.message));
    };
    worker.postMessage({ active: true, payloads });
    return true;
  }

  detach(peer) {
    const entry = this.senders.get(peer);
    if (!entry) return;
    this.senders.delete(peer);
    entry.onError = null;
    entry.worker.onmessage = null;
    entry.worker.postMessage({ active: false });
  }

  configure(settings) {
    this.lastBitrate = this.maxBitrate();
    this.bridge.command({ type: 'start', ...settings, bitrate: this.lastBitrate });
  }

  async updateBitrate() {
    if (!this.paused && performance.now() - this.lastFrame > 4000) {
      this.onError(new Error('helper deixou de entregar quadros'));
      return;
    }
    const reports = await Promise.all([...this.senders.values()].map(({ sender }) => sender.getStats().catch(() => null)));
    if (this.closed) return;
    const targets = reports.flatMap(report => report ? [...report.values()]
      .filter(stat => stat.type === 'outbound-rtp' && stat.kind === 'video' && stat.targetBitrate > 0)
      .map(stat => stat.targetBitrate) : []);
    const bitrate = Math.max(100_000, Math.floor(Math.min(this.maxBitrate(), ...targets)));
    if (bitrate !== this.lastBitrate) {
      this.lastBitrate = bitrate;
      this.bridge.command({ type: 'bitrate', bitrate });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.switchWait?.reject(new DOMException("Captura encerrada.", "AbortError"));
    this.preview?.close();
    clearInterval(this.statsTimer);
    for (const peer of this.senders.keys()) this.detach(peer);
    this.track.stop();
    this.bridge.stop();
  }
}
