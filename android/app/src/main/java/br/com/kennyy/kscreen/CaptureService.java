package br.com.kennyy.kscreen;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Surface;
import android.view.WindowManager;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Comparator;
import java.util.concurrent.atomic.AtomicInteger;

public final class CaptureService extends Service {
    interface Listener {
        void event(int id, String type, String message);
        void packet(byte[] bytes);
    }

    static Listener listener;
    private static CaptureService instance;
    private static final String TAG = "kScreenCapture";
    private static final String CHANNEL = "screen-capture";
    private static final String STOP = "br.com.kennyy.kscreen.STOP_CAPTURE";
    private static final int NOTIFICATION = 1;
    private static final int HEADER_SIZE = 16;
    private static final int VIDEO = 1;
    private static final int AUDIO = 2;
    private static final byte[] START_CODE = {0, 0, 0, 1};
    private final Handler main = new Handler(Looper.getMainLooper());
    private HandlerThread workerThread;
    private Handler worker;
    private Session current;

    static void quality(int id, int resolution, int fps) {
        if (instance == null) return;
        var service = instance;
        service.worker.post(() -> {
            Session session = service.current;
            if (session == null || session.id != id) return;
            session.resolution = validResolution(resolution);
            session.fps = validFps(fps);
            service.reconfigure(session);
        });
    }

    static void keyframe(int id) {
        if (instance == null) return;
        var service = instance;
        service.worker.post(() -> {
            Session session = service.current;
            if (session != null && session.id == id) requestSync(session);
        });
    }

    static void acknowledge(int id, int type) {
        if (instance == null || (type != VIDEO && type != AUDIO)) return;
        var service = instance;
        service.worker.post(() -> {
            Session session = service.current;
            if (session == null || session.id != id) return;
            AtomicInteger queue = type == VIDEO ? session.videoQueue : session.audioQueue;
            queue.updateAndGet(pending -> Math.max(0, pending - 1));
        });
    }

    @Override
    public void onCreate() {
        super.onCreate();
        workerThread = new HandlerThread("kScreen projection");
        workerThread.start();
        worker = new Handler(workerThread.getLooper());
        instance = this;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }
        if (STOP.equals(intent.getAction())) {
            int id = intent.getIntExtra("id", 0);
            worker.post(() -> {
                if (current != null && current.id != id) return;
                if (current != null) finish(current, "ended");
                main.post(() -> stopSelfResult(startId));
            });
            return START_NOT_STICKY;
        }

        int id = intent.getIntExtra("id", 0);
        Intent consent;
        if (Build.VERSION.SDK_INT >= 33) consent = intent.getParcelableExtra("consent", Intent.class);
        else consent = intent.getParcelableExtra("consent");
        if (id <= 0 || consent == null) {
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }
        try {
            showNotification(id);
        } catch (RuntimeException ex) {
            Log.e(TAG, "Foreground service", ex);
            event(id, "error");
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }
        int resolution = validResolution(intent.getIntExtra("resolution", 720));
        int fps = validFps(intent.getIntExtra("fps", 30));
        boolean audio = intent.getBooleanExtra("audio", false);
        worker.post(() -> begin(new Session(id, startId, resolution, fps), consent, audio));
        return START_NOT_STICKY;
    }

    private void showNotification(int id) {
        var manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL,
                localized("Compartilhamento de tela", "Screen sharing"), NotificationManager.IMPORTANCE_LOW));
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        var open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), flags);
        var stop = PendingIntent.getService(this, 0,
                new Intent(this, CaptureService.class).setAction(STOP).putExtra("id", id), flags);
        var notification = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_projection)
                .setContentTitle(localized("kScreen está compartilhando sua tela", "kScreen is sharing your screen"))
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(null, localized("Parar", "Stop"), stop).build())
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .build();
        startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
    }

    private void begin(Session session, Intent consent, boolean audio) {
        if (current != null) finish(current, "ended");
        current = session;
        try {
            var manager = getSystemService(MediaProjectionManager.class);
            session.projection = manager.getMediaProjection(Activity.RESULT_OK, consent);
            if (session.projection == null) throw new IllegalStateException("MediaProjection not granted");
            session.callback = new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    if (current == session) finish(session, "ended");
                }

                @Override
                public void onCapturedContentResize(int width, int height) {
                    if (current != session || width < 2 || height < 2) return;
                    session.sourceWidth = width;
                    session.sourceHeight = height;
                    reconfigure(session);
                }
            };
            session.projection.registerCallback(session.callback, worker);
            readDisplaySize(session);
            if (audio) startAudio(session);
            event(session.id, session.audio == null ? "started" : "startedWithAudio");
            applyQuality(session);
        } catch (RuntimeException | IOException ex) {
            fail(session, ex);
        }
    }

    private void readDisplaySize(Session session) {
        var manager = getSystemService(WindowManager.class);
        if (Build.VERSION.SDK_INT >= 30) {
            Rect screen = manager.getMaximumWindowMetrics().getBounds();
            session.sourceWidth = screen.width();
            session.sourceHeight = screen.height();
        } else {
            DisplayMetrics metrics = new DisplayMetrics();
            manager.getDefaultDisplay().getRealMetrics(metrics);
            session.sourceWidth = metrics.widthPixels;
            session.sourceHeight = metrics.heightPixels;
        }
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (Build.VERSION.SDK_INT >= 34) return;
        worker.post(() -> {
            Session session = current;
            if (session == null) return;
            readDisplaySize(session);
            reconfigure(session);
        });
    }

    private void reconfigure(Session session) {
        try {
            applyQuality(session);
        } catch (RuntimeException | IOException ex) {
            fail(session, ex);
        }
    }

    private void applyQuality(Session session) throws IOException {
        int shortSide = Math.min(session.sourceWidth, session.sourceHeight);
        double scale = session.resolution == 0 ? 1 : Math.min(1, session.resolution / (double) shortSide);
        int requestedWidth = Math.max(2, (int) (session.sourceWidth * scale) & ~1);
        int requestedHeight = Math.max(2, (int) (session.sourceHeight * scale) & ~1);
        if (session.requestWidth == requestedWidth && session.requestHeight == requestedHeight
                && session.requestFps == session.fps) return;
        session.requestWidth = requestedWidth;
        session.requestHeight = requestedHeight;
        session.requestFps = session.fps;

        if (session.display != null) session.display.setSurface(null);
        releaseEncoder(session);
        event(session.id, "reset");
        MediaCodecInfo[] encoders = new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos();
        Arrays.sort(encoders, Comparator.comparing(MediaCodecInfo::isSoftwareOnly));
        for (double fallback : new double[]{1, .75, .5}) {
            for (MediaCodecInfo info : encoders) {
                if (!info.isEncoder() || !Arrays.asList(info.getSupportedTypes()).contains(MediaFormat.MIMETYPE_VIDEO_AVC)) continue;
                try {
                    if (startEncoder(session, info, fallback)) return;
                } catch (IOException | RuntimeException ex) {
                    Log.w(TAG, "Could not configure " + info.getName(), ex);
                    releaseEncoder(session);
                }
            }
        }
        throw new IOException("No AVC surface encoder could handle this display");
    }

    private boolean startEncoder(Session session, MediaCodecInfo info, double scale) throws IOException {
        var caps = info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC);
        if (Arrays.stream(caps.colorFormats).noneMatch(color -> color == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)) return false;
        var video = caps.getVideoCapabilities();
        int width = align(session.requestWidth * scale, video.getWidthAlignment());
        int height = align(session.requestHeight * scale, video.getHeightAlignment());
        if (!video.isSizeSupported(width, height)) return false;
        int fps = Math.min(session.fps, video.getSupportedFrameRatesFor(width, height).getUpper().intValue());
        if (fps <= 0) return false;
        var format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        format.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps);
        format.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 1_000_000L / Math.min(fps, 5));
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        int bitrate = (int) Math.min(24_000_000L, (long) width * height * fps / 7);
        format.setInteger(MediaFormat.KEY_BIT_RATE, video.getBitrateRange().clamp(bitrate));

        MediaCodec codec = MediaCodec.createByCodecName(info.getName());
        session.codec = codec;
        codec.setCallback(new MediaCodec.Callback() {
            @Override
            public void onInputBufferAvailable(MediaCodec codec, int index) { }

            @Override
            public void onOutputBufferAvailable(MediaCodec codec, int index, MediaCodec.BufferInfo info) {
                if (current != session || session.codec != codec) return;
                try {
                    sendVideo(session, codec, index, info);
                } catch (RuntimeException ex) {
                    fail(session, ex);
                    return;
                }
                codec.releaseOutputBuffer(index, false);
            }

            @Override
            public void onError(MediaCodec codec, MediaCodec.CodecException error) {
                if (current == session && session.codec == codec) fail(session, error);
            }

            @Override
            public void onOutputFormatChanged(MediaCodec codec, MediaFormat format) {
                if (current != session || session.codec != codec) return;
                var csd = new ByteArrayOutputStream();
                for (String key : new String[]{"csd-0", "csd-1"}) {
                    ByteBuffer buffer = format.getByteBuffer(key);
                    if (buffer == null) continue;
                    byte[] bytes = new byte[buffer.remaining()];
                    buffer.duplicate().get(bytes);
                    byte[] nal = annexB(bytes);
                    csd.write(nal, 0, nal.length);
                }
                session.codecData = csd.toByteArray();
            }
        }, worker);
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        session.surface = codec.createInputSurface();
        codec.start();
        int density = getResources().getDisplayMetrics().densityDpi;
        if (session.display == null) {
            session.display = session.projection.createVirtualDisplay("kScreen", width, height, density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, session.surface, null, worker);
            if (session.display == null) throw new IOException("Virtual display unavailable");
        } else {
            session.display.resize(width, height, density);
            session.display.setSurface(session.surface);
        }
        return true;
    }

    private void sendVideo(Session session, MediaCodec codec, int index, MediaCodec.BufferInfo info) {
        ByteBuffer output = codec.getOutputBuffer(index);
        if (output == null || info.size <= 0) return;
        if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
            byte[] config = new byte[info.size];
            output.get(config);
            session.codecData = annexB(config);
            return;
        }
        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
        if (session.videoQueue.get() >= 4) {
            session.waitForKey = true;
            requestSync(session);
            return;
        }
        if (session.waitForKey && !key) return;
        byte[] frame = new byte[info.size];
        output.get(frame);
        frame = annexB(frame);
        byte[] config = key ? session.codecData : new byte[0];
        ByteBuffer packet = packet(session.id, VIDEO, key, info.presentationTimeUs, frame.length + config.length);
        packet.put(config).put(frame);
        session.waitForKey = false;
        deliver(session.videoQueue, packet.array());
    }

    private static byte[] annexB(byte[] bytes) {
        if (bytes.length >= 3 && bytes[0] == 0 && bytes[1] == 0
                && (bytes[2] == 1 || (bytes.length >= 4 && bytes[2] == 0 && bytes[3] == 1))) return bytes;
        ByteBuffer input = ByteBuffer.wrap(bytes);
        var result = new ByteArrayOutputStream(bytes.length + 4);
        while (input.remaining() >= 4) {
            int length = input.getInt();
            if (length <= 0 || length > input.remaining()) return bytes;
            result.write(START_CODE, 0, START_CODE.length);
            result.write(bytes, input.position(), length);
            input.position(input.position() + length);
        }
        return input.hasRemaining() || result.size() == 0 ? bytes : result.toByteArray();
    }

    private static void requestSync(Session session) {
        if (session.codec == null) return;
        long now = android.os.SystemClock.elapsedRealtime();
        if (now - session.requestedSync < 200) return;
        session.requestedSync = now;
        Bundle params = new Bundle();
        params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        try {
            session.codec.setParameters(params);
        } catch (IllegalStateException ignored) { }
    }

    private void startAudio(Session session) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
        AudioRecord recorder = null;
        try {
            var format = new AudioFormat.Builder().setSampleRate(48000)
                    .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build();
            var config = new AudioPlaybackCaptureConfiguration.Builder(session.projection)
                    .excludeUid(android.os.Process.myUid()).build();
            int minimum = AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
            recorder = new AudioRecord.Builder().setAudioFormat(format)
                    .setAudioPlaybackCaptureConfig(config).setBufferSizeInBytes(Math.max(15360, minimum)).build();
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("Playback audio could not start");
            }
            session.audio = recorder;
            AudioRecord source = recorder;
            new Thread(() -> readAudio(session, source), "kScreen playback audio").start();
        } catch (RuntimeException ex) {
            if (recorder != null) recorder.release();
            session.audio = null;
            Log.w(TAG, "Playback audio unavailable", ex);
        }
    }

    private void readAudio(Session session, AudioRecord source) {
        byte[] pcm = new byte[3840]; // 20 ms, stereo 48 kHz
        try {
            while (session.audio == source) {
                int length = source.read(pcm, 0, pcm.length, AudioRecord.READ_BLOCKING);
                if (length <= 0 || session.audio != source) break;
                if (session.audioQueue.get() >= 5) continue;
                ByteBuffer data = packet(session.id, AUDIO, false, 0, length);
                data.put(pcm, 0, length);
                deliver(session.audioQueue, data.array());
            }
        } catch (RuntimeException ex) {
            Log.w(TAG, "Playback audio stopped", ex);
        } finally {
            if (session.audio == source) event(session.id, "audioEnded");
            source.release();
        }
    }

    private static ByteBuffer packet(int id, int type, boolean key, long timestamp, int size) {
        return ByteBuffer.allocate(HEADER_SIZE + size).order(ByteOrder.LITTLE_ENDIAN)
                .putInt(id).put((byte) type).put((byte) (key ? 1 : 0)).putShort((short) 0).putLong(timestamp);
    }

    private void deliver(AtomicInteger pending, byte[] data) {
        pending.incrementAndGet();
        main.post(() -> {
            if (listener != null) listener.packet(data);
        });
    }

    private void event(int id, String event) {
        main.post(() -> {
            if (listener != null) listener.event(id, event, "error".equals(event)
                ? localized("A captura de tela do Android falhou.", "Android screen capture failed.") : null);
        });
    }

    private void fail(Session session, Exception ex) {
        Log.e(TAG, "Projection failed", ex);
        finish(session, "error");
    }

    private void finish(Session session, String type) {
        if (current != session) return;
        current = null;
        AudioRecord audio = session.audio;
        session.audio = null;
        if (audio != null) {
            try { audio.stop(); } catch (IllegalStateException ignored) { }
        }
        if (session.display != null) session.display.release();
        releaseEncoder(session);
        if (session.projection != null) {
            if (session.callback != null) session.projection.unregisterCallback(session.callback);
            session.projection.stop();
        }
        event(session.id, type);
        main.post(() -> stopSelfResult(session.startId));
    }

    private static void releaseEncoder(Session session) {
        MediaCodec codec = session.codec;
        session.codec = null;
        if (codec != null) {
            try { codec.release(); } catch (IllegalStateException ignored) { }
        }
        if (session.surface != null) {
            session.surface.release();
            session.surface = null;
        }
        session.codecData = new byte[0];
        session.waitForKey = true;
    }

    private static int align(double dimension, int alignment) {
        return Math.max(alignment, (int) (dimension / alignment) * alignment);
    }

    private static int validResolution(int resolution) {
        return switch (resolution) {
            case 0, 480, 720, 1080, 1440 -> resolution;
            default -> 720;
        };
    }

    private static int validFps(int fps) {
        return fps == 60 || fps == 15 ? fps : 30;
    }

    private String localized(String pt, String en) {
        return getResources().getConfiguration().getLocales().get(0).getLanguage().equals("pt") ? pt : en;
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        worker.post(() -> {
            if (current != null) finish(current, "ended");
            workerThread.quitSafely();
        });
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private static final class Session {
        final int id;
        final int startId;
        final AtomicInteger videoQueue = new AtomicInteger();
        final AtomicInteger audioQueue = new AtomicInteger();
        int resolution;
        int fps;
        int sourceWidth;
        int sourceHeight;
        int requestWidth;
        int requestHeight;
        int requestFps;
        long requestedSync;
        boolean waitForKey = true;
        MediaProjection projection;
        MediaProjection.Callback callback;
        VirtualDisplay display;
        MediaCodec codec;
        Surface surface;
        byte[] codecData = new byte[0];
        volatile AudioRecord audio;

        Session(int id, int startId, int resolution, int fps) {
            this.id = id;
            this.startId = startId;
            this.resolution = resolution;
            this.fps = fps;
        }
    }
}
