// Separate the local preview from the carrier track used by WebRTC.
export class NativePreview {
  constructor(onError, keyframe) {
    this.onError = onError;
    this.lastPaint = -Infinity;
    this.keyframe = keyframe;
    this.canvas = document.createElement('canvas');
    this.canvas.width = 64;
    this.canvas.height = 36;
    this.context = this.canvas.getContext('2d', { alpha: false });
    this.stream = this.canvas.captureStream(0);
    this.track = this.stream.getVideoTracks()[0];
  }

  submit(data, key, timestamp) {
    if (this.disabled) return;
    try {
      if (this.decoder?.decodeQueueSize >= 4) {
        this.reset();
        if (!key) this.keyframe();
      }
      if (!this.decoder) {
        if (!key) return;
        const codec = avcCodec(data);
        if (!codec) throw new Error('IDR sem SPS');
        const decoder = new VideoDecoder({
          output: (frame) => {
            try {
              if (this.decoder !== decoder) return;
              const now = performance.now();
              if (now - this.lastPaint < 30) return;
              this.lastPaint = now;
              const scale = Math.min(1, 1280 / frame.displayWidth, 720 / frame.displayHeight);
              const width = Math.max(1, Math.round(frame.displayWidth * scale));
              const height = Math.max(1, Math.round(frame.displayHeight * scale));
              if (width !== this.canvas.width) this.canvas.width = width;
              if (height !== this.canvas.height) this.canvas.height = height;
              this.track.requestFrame();
              this.context.drawImage(frame, 0, 0, width, height);
              this.ready = true;
            } catch (err) {
              this.fail(err);
            } finally {
              frame.close();
            }
          },
          error: (err) => {
            if (this.decoder === decoder) this.fail(err);
          }
        });
        this.decoder = decoder;
        decoder.configure({ codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
      }
      this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
    } catch (err) {
      this.fail(err);
    }
  }

  fail(err) {
    this.reset();
    this.disabled = true;
    this.onError(err);
  }

  reset() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.disabled = false;
    this.lastPaint = -Infinity;
  }

  close() {
    this.reset();
    this.track.stop();
  }
}

export function avcCodec(bytes) {
  for (let i = 0; i + 6 < bytes.length; i++) {
    if (bytes[i] || bytes[i + 1] || bytes[i + 2] !== 1 || (bytes[i + 3] & 31) !== 7) continue;
    const profile = [...bytes.subarray(i + 4, i + 7)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return 'avc1.' + profile;
  }
  return null;
}
