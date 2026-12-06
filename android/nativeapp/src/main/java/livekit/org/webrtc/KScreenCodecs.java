package livekit.org.webrtc;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCrypto;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.Surface;

import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.ByteBuffer;

/**
 * The stock hardware codecs of WebRTC, set up for low latency.
 *
 * WebRTC's MediaCodec encoder drops every frame while more than two are inside the codec. The
 * Qualcomm encoders keep three or four frames by default, so a 60 FPS screen share went out with
 * irregular gaps ("Dropped frame, encoder queue full") and a growing delay. Asking the codec for
 * real-time priority and low latency makes it hand each frame back right away. The decoder gets
 * the same request, so a watched stream is shown as soon as it arrives.
 *
 * This class sits in WebRTC's package because the codec classes are package-private. If the
 * library changes and the field below is gone, the codecs work exactly as before.
 */
public final class KScreenCodecs {
    private static final String TAG = "KScreenCodecs";

    private KScreenCodecs() {}

    public static VideoEncoderFactory encoders(EglBase.Context egl) {
        return encoders(egl, false);
    }

    public static VideoEncoderFactory encoders(EglBase.Context egl, boolean diagnostics) {
        HardwareVideoEncoderFactory hardware = new HardwareVideoEncoderFactory(egl, true, true);
        return new DefaultVideoEncoderFactory(new VideoEncoderFactory() {
            @Override
            public VideoEncoder createEncoder(VideoCodecInfo info) {
                VideoEncoder encoder = hardware.createEncoder(info);
                if (encoder != null) lowLatency(encoder, true);
                return diagnostics && encoder != null ? new KScreenEncoderDiagnostics(encoder) : encoder;
            }

            @Override
            public VideoCodecInfo[] getSupportedCodecs() {
                return hardware.getSupportedCodecs();
            }
        });
    }

    public static VideoDecoderFactory decoders(EglBase.Context egl) {
        HardwareVideoDecoderFactory hardware = new HardwareVideoDecoderFactory(egl);
        return new DefaultVideoDecoderFactory(new VideoDecoderFactory() {
            @Override
            public VideoDecoder createDecoder(VideoCodecInfo info) {
                VideoDecoder decoder = hardware.createDecoder(info);
                if (decoder != null) lowLatency(decoder, false);
                return decoder;
            }

            @Override
            public VideoCodecInfo[] getSupportedCodecs() {
                return hardware.getSupportedCodecs();
            }
        });
    }

    private static void lowLatency(Object codec, boolean encoder) {
        try {
            Field field = codec.getClass().getDeclaredField("mediaCodecWrapperFactory");
            field.setAccessible(true);
            field.set(codec, (MediaCodecWrapperFactory) name -> new Wrapper(MediaCodec.createByCodecName(name), encoder));
        } catch (ReflectiveOperationException | RuntimeException error) {
            Log.w(TAG, "Codec sem ajuste de baixa latência: " + error);
        }
    }

    /** Same as WebRTC's own wrapper, plus the low-latency keys at configure time. */
    private static final class Wrapper implements MediaCodecWrapper {
        private final MediaCodec codec;
        private final boolean encoder;

        Wrapper(MediaCodec codec, boolean encoder) {
            this.codec = codec;
            this.encoder = encoder;
        }

        @Override
        public void configure(MediaFormat format, Surface surface, MediaCrypto crypto, int flags) {
            MediaFormat tuned = new MediaFormat(format);
            tune(tuned);
            try {
                codec.configure(tuned, surface, crypto, flags);
                Log.i(TAG, (encoder ? "Encoder" : "Decoder") + " em baixa latência: " + codec.getName());
                return;
            } catch (RuntimeException error) {
                // A codec that refuses one of the keys: back to WebRTC's own setup.
                Log.w(TAG, "Baixa latência recusada por " + codec.getName() + ": " + error);
                codec.reset();
            }
            codec.configure(format, surface, crypto, flags);
        }

        private void tune(MediaFormat format) {
            // 0 = real time: the codec runs at the clock it needs for the frame rate.
            format.setInteger(MediaFormat.KEY_PRIORITY, 0);
            if (encoder) {
                if (Build.VERSION.SDK_INT >= 30) format.setInteger(MediaFormat.KEY_LATENCY, 1);
                format.setInteger("vendor.qti-ext-enc-low-latency.enable", 1);
            } else {
                MediaCodecInfo.CodecCapabilities caps = capabilities(format);
                if (Build.VERSION.SDK_INT >= 30 && caps != null
                    && caps.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)) {
                    format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
                }
                format.setInteger("vendor.qti-ext-dec-low-latency.enable", 1);
            }
        }

        private MediaCodecInfo.CodecCapabilities capabilities(MediaFormat format) {
            try {
                return codec.getCodecInfo().getCapabilitiesForType(format.getString(MediaFormat.KEY_MIME));
            } catch (RuntimeException error) {
                return null;
            }
        }

        @Override public void start() { codec.start(); }
        @Override public void flush() { codec.flush(); }
        @Override public void stop() { codec.stop(); }
        @Override public void release() { codec.release(); }
        @Override public int dequeueInputBuffer(long timeoutUs) { return codec.dequeueInputBuffer(timeoutUs); }
        @Override public void queueInputBuffer(int index, int offset, int size, long presentationTimeUs, int flags) {
            codec.queueInputBuffer(index, offset, size, presentationTimeUs, flags);
        }
        @Override public int dequeueOutputBuffer(MediaCodec.BufferInfo info, long timeoutUs) { return codec.dequeueOutputBuffer(info, timeoutUs); }
        @Override public void releaseOutputBuffer(int index, boolean render) { codec.releaseOutputBuffer(index, render); }
        @Override public MediaFormat getInputFormat() { return codec.getInputFormat(); }
        @Override public MediaFormat getOutputFormat() { return codec.getOutputFormat(); }
        @Override public MediaFormat getOutputFormat(int index) { return codec.getOutputFormat(index); }
        @Override public ByteBuffer getInputBuffer(int index) { return codec.getInputBuffer(index); }
        @Override public ByteBuffer getOutputBuffer(int index) { return codec.getOutputBuffer(index); }
        @Override public Surface createInputSurface() { return codec.createInputSurface(); }
        @Override public void setParameters(Bundle params) { codec.setParameters(params); }
        @Override public MediaCodecInfo getCodecInfo() { return codec.getCodecInfo(); }
    }
}
