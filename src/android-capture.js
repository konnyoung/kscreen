import { NativePreview } from './native-preview.js';

const captures = new Map();
const replies = new Map();
const host = globalThis.kscreenAndroidHost;
const HEADER_BYTES = 16;
const CLIP_CHUNK_BYTES = 256 * 1024;
let nextId = Math.floor(Math.random() * 0x40000000);

export const isAndroidApp = !!host || /kScreenAndroid\//.test(globalThis.navigator?.userAgent || '');

function send(type, id, fields) {
  host?.postMessage(JSON.stringify({ type, id, ...fields }));
}

export function shareAndroidInvite(url) {
  if (!host) return false;
  send('share', 0, { url });
  return true;
}

export function copyAndroidText(text) {
  if (!host) return false;
  send('copy', 0, { text });
  return true;
}

if (host) {
  host.onmessage = ({ data }) => {
    if (typeof data === 'string') {
      const event = JSON.parse(data);
      if (event.type === 'reply') {
        replies.get(event.id)?.(event.result);
        return;
      }
      captures.get(event.id)?.event(event);
    } else if (data instanceof ArrayBuffer && data.byteLength > HEADER_BYTES) {
      const header = new DataView(data);
      const id = header.getUint32(0, true);
      const type = header.getUint8(4);
      try {
        captures.get(id)?.packet(type, header, data);
      } finally {
        send('ack', id, { packetType: type });
      }
    }
  };
}

function requestClip(type, fields, bytes) {
  const id = ++nextId;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      replies.delete(id);
      resolve({ error: 'write' });
    }, 15_000);
    replies.set(id, result => {
      clearTimeout(timer);
      replies.delete(id);
      resolve(result);
    });
    if (!bytes) {
      send(type, id, fields);
      return;
    }
    const data = new Uint8Array(bytes.byteLength + 8);
    const header = new DataView(data.buffer);
    header.setUint32(0, id, true);
    header.setUint32(4, fields.clipId, true);
    data.set(bytes, 8);
    host.postMessage(data.buffer);
  });
}

const REPLAY_KEY = 'kscreen.android.replay';
const REPLAY_DEFAULTS = { enabled: false, seconds: 30, mic: true, micAlways: false, voices: false, micMode: 'mixed' };
function replaySettings() {
  try {
    return { ...REPLAY_DEFAULTS, ...JSON.parse(localStorage.getItem(REPLAY_KEY)) };
  } catch {
    return { ...REPLAY_DEFAULTS };
  }
}

export const androidReplayBridge = host && typeof VideoEncoder === 'function'
  && typeof MediaStreamTrackProcessor === 'function' ? {
    api: 1,
    capabilities: async () => ({ api: 1, features: ['replay'], durations: [15, 30, 60], hotkeys: [], shortcut: { via: 'app' } }),
    getSettings: async () => replaySettings(),
    setSettings: async (patch) => {
      const settings = { ...replaySettings(), ...patch };
      localStorage.setItem(REPLAY_KEY, JSON.stringify(settings));
      return settings;
    },
    setActive: async () => ({ registered: false }),
    onHotkey: () => {},
    clip: {
      begin: ({ size }) => requestClip('clipBegin', { size }),
      async write(clipId, bytes) {
        for (let offset = 0; offset < bytes.byteLength; offset += CLIP_CHUNK_BYTES) {
          const result = await requestClip('clipWrite', { clipId }, bytes.subarray(offset, offset + CLIP_CHUNK_BYTES));
          if (!result.ok) return result;
        }
        return { ok: true };
      },
      end: clipId => requestClip('clipEnd', { clipId }),
      abort: clipId => requestClip('clipAbort', { clipId })
    },
    openFolder: async () => send('clipBrowse', 0),
    showClip: path => send('clipOpen', 0, { path })
  } : null;

export class AndroidCapture {
  constructor(localize) {
    if (!host || typeof VideoDecoder !== 'function'
        || typeof EncodedVideoChunk !== 'function' || typeof VideoFrame !== 'function') {
      throw new Error(localize('Atualize o Android System WebView para compartilhar sua tela.'));
    }
    this.localize = localize;
    this.id = ++nextId;
    this.video = new NativePreview(
      err => this.end(err, true),
      () => send('keyframe', this.id),
      () => this.ready()
    );
    this.stream = this.video.stream;
    this.audioSetup = null;
    this.audioContext = null;
    try {
      this.audioContext = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.audioSetup = this.audioContext.audioWorklet.addModule('/desktop-audio-worklet.js').then(() => {
        if (this.closed) return null;
        const node = new AudioWorkletNode(this.audioContext, 'kscreen-pcm-player', {
          numberOfInputs: 0, outputChannelCount: [2], processorOptions: { channels: 2 }
        });
        const destination = this.audioContext.createMediaStreamDestination();
        node.connect(destination);
        return { node, track: destination.stream.getAudioTracks()[0] };
      }).catch(() => null);
    } catch {
      // Video remains available without an audio worklet.
    }
    captures.set(this.id, this);
    this.started = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  start(settings, audio) {
    send('start', this.id, { ...this.options(settings), audio });
    return this.started;
  }

  options(settings) {
    return { resolution: Number(settings.resolution) || 0, fps: settings.fps };
  }

  configure(settings) {
    send('quality', this.id, this.options(settings));
  }

  async event({ type, message }) {
    switch (type) {
      case 'started':
      case 'startedWithAudio':
        this.timer = setTimeout(() => this.end(new Error(this.localize('A captura de tela não retornou quadros.')), true), 10_000);
        if (type === 'startedWithAudio') {
          this.audio = await this.audioSetup;
          if (this.closed || this.audioFailed) {
            this.audio?.track.stop();
          } else if (this.audio) {
            this.audioContext.resume().catch(() => {});
            this.stream.addTrack(this.audio.track);
          }
        }
        this.initialized = true;
        this.ready();
        break;
      case 'reset':
        this.video.reset();
        break;
      case 'cancelled':
        this.end(new DOMException('Seleção cancelada.', 'NotAllowedError'));
        break;
      case 'ended':
        this.end(new DOMException('Captura encerrada.', 'AbortError'));
        break;
      case 'error':
        this.end(new Error(message));
        break;
      case 'audioEnded':
        this.audioFailed = true;
        if (this.audio) {
          this.stream.removeTrack(this.audio.track);
          this.audio.track.stop();
          this.audio = null;
        }
        this.audioContext?.close().catch(() => {});
        break;
    }
  }

  packet(type, header, data) {
    if (type === 1) {
      const bytes = new Uint8Array(data, HEADER_BYTES);
      const timestamp = Number(header.getBigUint64(8, true));
      this.video.submit(bytes, header.getUint8(5) === 1, timestamp);
    } else if (type === 2 && this.audio) {
      const pcm = data.slice(HEADER_BYTES);
      this.audio.node.port.postMessage(pcm, [pcm]);
    }
  }

  ready() {
    if (this.closed || !this.initialized || !this.video.ready) return;
    clearTimeout(this.timer);
    this.resolve(this.stream);
  }

  end(error = new DOMException('Captura encerrada.', 'AbortError'), notifyHost = false) {
    if (this.closed) return;
    this.closed = true;
    captures.delete(this.id);
    clearTimeout(this.timer);
    if (notifyHost) send('stop', this.id);
    this.video.close();
    this.audio?.track.stop();
    this.audioContext?.close().catch(() => {});
    this.reject(error);
    this.onEnded?.(error);
  }
}
