// Separate the local preview from the carrier track used by WebRTC.
export class NativePreview {
  constructor(onError, keyframe, onFrame) {
    this.onError = onError;
    this.lastPaint = -Infinity;
    this.keyframe = keyframe;
    this.onFrame = onFrame;
    // Linux builds may have no hardware decoder (VA-API decode is off): then the CPU decodes.
    this.acceleration = 'prefer-hardware';
    // The decoded frames go straight into a track: full size and every frame. The canvas it
    // replaced was capped at 1280×720 and ~33 fps (a 3440×1440 screen showed as 1280×534).
    if (typeof MediaStreamTrackGenerator === 'function') {
      this.track = new MediaStreamTrackGenerator({ kind: 'video' });
      this.writer = this.track.writable.getWriter();
      this.pendingWrites = 0;
      this.stream = new MediaStream([this.track]);
      return;
    }
    this.canvas = document.createElement('canvas');
    this.canvas.width = 64;
    this.canvas.height = 36;
    this.context = this.canvas.getContext('2d', { alpha: false });
    this.stream = this.canvas.captureStream(0);
    this.track = this.stream.getVideoTracks()[0];
  }

  paint(frame) {
    if (this.writer) {
      // Nobody drawing it (window hidden): drop instead of piling frames up.
      if (this.pendingWrites >= 2 || this.track.readyState === 'ended') {
        frame.close();
        return;
      }
      this.pendingWrites++;
      // The generator closes the frame once it is written.
      this.writer.write(frame).catch(() => {}).finally(() => { this.pendingWrites--; });
      return;
    }
    try {
      const now = performance.now();
      if (now - this.lastPaint < 15) return;
      this.lastPaint = now;
      if (frame.displayWidth !== this.canvas.width) this.canvas.width = frame.displayWidth;
      if (frame.displayHeight !== this.canvas.height) this.canvas.height = frame.displayHeight;
      this.track.requestFrame();
      this.context.drawImage(frame, 0, 0);
    } finally {
      frame.close();
    }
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
            if (this.decoder !== decoder) {
              frame.close();
              return;
            }
            try {
              this.paint(frame);
              this.ready = true;
              this.onFrame?.();
            } catch (err) {
              this.fail(err);
            }
          },
          error: (err) => {
            if (this.decoder !== decoder) return;
            if (this.acceleration === 'prefer-hardware') {
              this.acceleration = 'no-preference';
              this.reset();
              this.keyframe();
            } else this.fail(err);
          }
        });
        this.decoder = decoder;
        decoder.configure({ codec, hardwareAcceleration: this.acceleration, optimizeForLatency: true });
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
    this.ready = false;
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
