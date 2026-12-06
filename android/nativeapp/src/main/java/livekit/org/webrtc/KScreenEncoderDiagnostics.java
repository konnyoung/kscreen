package livekit.org.webrtc;

import android.os.SystemClock;
import android.util.Log;
import java.util.concurrent.atomic.AtomicInteger;

/** Counts actual hardware encoder calls and callback frames in debug SFU sessions. */
final class KScreenEncoderDiagnostics implements VideoEncoder {
    private final VideoEncoder encoder;
    private final AtomicInteger outputs = new AtomicInteger();
    private final AtomicInteger keyFrames = new AtomicInteger();
    private long intervalStart;
    private int inputs;
    private int rejected;
    private int errors;
    private int width;
    private int height;

    KScreenEncoderDiagnostics(VideoEncoder encoder) {
        this.encoder = encoder;
    }

    @Override
    public VideoCodecStatus initEncode(Settings settings, Callback callback) {
        width = settings.width;
        height = settings.height;
        intervalStart = SystemClock.elapsedRealtime();
        Log.i("SfuHardwareEncoder", "init " + width + "x" + height + " " + getImplementationName());
        return encoder.initEncode(settings, (image, info) -> {
            outputs.incrementAndGet();
            if (image.frameType == EncodedImage.FrameType.VideoFrameKey) keyFrames.incrementAndGet();
            callback.onEncodedFrame(image, info);
        });
    }

    @Override
    public VideoCodecStatus encode(VideoFrame frame, EncodeInfo info) {
        inputs++;
        VideoCodecStatus status = encoder.encode(frame, info);
        if (status == VideoCodecStatus.NO_OUTPUT) rejected++;
        else if (status != VideoCodecStatus.OK) errors++;
        long now = SystemClock.elapsedRealtime();
        long elapsed = now - intervalStart;
        if (elapsed >= 2000) {
            Log.i("SfuHardwareEncoder", width + "x" + height + " intervalMs=" + elapsed +
                " inputs=" + inputs + " outputs=" + outputs.getAndSet(0) + " rejected=" + rejected +
                " errors=" + errors + " keyFrames=" + keyFrames.getAndSet(0));
            inputs = rejected = errors = 0;
            intervalStart = now;
        }
        return status;
    }

    @Override public VideoCodecStatus release() { return encoder.release(); }
    @Override public long createNative(long environment) { return encoder.createNative(environment); }
    @Override public boolean isHardwareEncoder() { return encoder.isHardwareEncoder(); }
    @Override public String getImplementationName() { return encoder.getImplementationName(); }
    @Override public ScalingSettings getScalingSettings() { return encoder.getScalingSettings(); }
    @Override public ResolutionBitrateLimits[] getResolutionBitrateLimits() { return encoder.getResolutionBitrateLimits(); }
    @Override public EncoderInfo getEncoderInfo() { return encoder.getEncoderInfo(); }
    @Override public VideoCodecStatus setRateAllocation(BitrateAllocation allocation, int fps) {
        return encoder.setRateAllocation(allocation, fps);
    }
    @Override public VideoCodecStatus setRates(RateControlParameters parameters) {
        return encoder.setRates(parameters);
    }
}
