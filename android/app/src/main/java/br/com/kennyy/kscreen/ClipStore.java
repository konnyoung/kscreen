package br.com.kennyy.kscreen;

import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class ClipStore {
    interface Reply {
        void send(int request, JSONObject result);
    }

    private static final String FOLDER = Environment.DIRECTORY_MOVIES + "/kScreen/";
    private static final long MAX_BYTES = 512L * 1024 * 1024;
    private static final int PART_BYTES = 256 * 1024;
    private static final Uri LIBRARY = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
    private final MainActivity activity;
    private final ContentResolver resolver;
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private int nextId;
    private Clip clip;

    ClipStore(MainActivity activity) {
        this.activity = activity;
        resolver = activity.getContentResolver();
    }

    void command(JSONObject command, Reply reply) {
        int id = command.optInt("id");
        int clipId = command.optInt("clipId");
        switch (command.optString("type")) {
            case "clipBegin" -> run(id, reply, () -> begin(command.optLong("size")));
            case "clipEnd" -> run(id, reply, () -> end(clipId));
            case "clipAbort" -> run(id, reply, () -> {
                if (clip != null && clip.id == clipId) abort();
                return value("ok", true);
            });
            case "clipOpen" -> open(command.optString("path"));
            case "clipBrowse" -> browse();
            default -> { }
        }
    }

    void write(byte[] bytes, Reply reply) {
        if (bytes.length <= 8 || bytes.length > 8 + PART_BYTES) return;
        ByteBuffer header = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        int id = header.getInt();
        int clipId = header.getInt();
        run(id, reply, () -> {
            if (clip == null || clip.id != clipId) return value("error", "invalid");
            int length = bytes.length - 8;
            if (length > clip.remaining) return value("error", "size");
            clip.stream.write(bytes, 8, length);
            clip.remaining -= length;
            return value("ok", true);
        });
    }

    private JSONObject begin(long size) throws IOException {
        if (size <= 0 || size > MAX_BYTES) return value("error", "size");
        if (clip != null) return value("error", "write");
        String date = new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss-SSS", Locale.ROOT).format(new Date());
        String name = "kScreen_" + date + ".mp4";
        var metadata = new ContentValues();
        metadata.put(MediaStore.Video.Media.DISPLAY_NAME, name);
        metadata.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
        metadata.put(MediaStore.Video.Media.RELATIVE_PATH, FOLDER);
        metadata.put(MediaStore.Video.Media.IS_PENDING, 1);
        Uri uri = resolver.insert(LIBRARY, metadata);
        if (uri == null) throw new IOException("MediaStore insert failed");
        clip = new Clip(++nextId, uri, name, size);
        clip.stream = resolver.openOutputStream(uri);
        if (clip.stream == null) throw new IOException("MediaStore stream unavailable");
        return value("id", clip.id);
    }

    private JSONObject end(int clipId) throws IOException, JSONException {
        if (clip == null || clip.id != clipId) return value("error", "invalid");
        if (clip.remaining != 0) return value("error", "size");
        clip.stream.close();
        var ready = new ContentValues();
        ready.put(MediaStore.Video.Media.IS_PENDING, 0);
        if (resolver.update(clip.uri, ready, null, null) != 1) throw new IOException("MediaStore publish failed");
        JSONObject result = value("path", clip.uri.toString()).put("name", clip.name);
        clip = null;
        return result;
    }

    private void abort() {
        Clip unfinished = clip;
        clip = null;
        if (unfinished == null) return;
        try {
            if (unfinished.stream != null) unfinished.stream.close();
        } catch (IOException ignored) { }
        try {
            resolver.delete(unfinished.uri, null, null);
        } catch (RuntimeException ex) {
            Log.w("kScreenClips", "Could not remove pending clip", ex);
        }
    }

    void reset() {
        writer.execute(this::abort);
    }

    void destroy() {
        reset();
        writer.shutdown();
    }

    private void open(String path) {
        if (!path.startsWith(LIBRARY + "/") || !path.substring(LIBRARY.toString().length() + 1).matches("[0-9]+")) return;
        Uri uri = Uri.parse(path);
        String ownerColumn = MediaStore.Video.Media.OWNER_PACKAGE_NAME;
        try (var cursor = resolver.query(uri, new String[]{ownerColumn}, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst() || !activity.getPackageName().equals(cursor.getString(0))) return;
            activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "video/mp4")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
        } catch (ActivityNotFoundException | SecurityException ignored) { }
    }

    private void browse() {
        Uri folder = DocumentsContract.buildDocumentUri("com.android.externalstorage.documents",
                "primary:" + Environment.DIRECTORY_MOVIES + "/kScreen");
        try {
            activity.startActivity(new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("video/mp4")
                    .addCategory(Intent.CATEGORY_OPENABLE).putExtra(DocumentsContract.EXTRA_INITIAL_URI, folder));
        } catch (ActivityNotFoundException ignored) { }
    }

    private interface Operation {
        JSONObject execute() throws IOException, JSONException;
    }

    private void run(int id, Reply reply, Operation operation) {
        writer.execute(() -> {
            JSONObject result;
            try {
                result = operation.execute();
            } catch (IOException | JSONException | RuntimeException ex) {
                Log.w("kScreenClips", "Clip write failed", ex);
                abort();
                result = value("error", "write");
            }
            JSONObject response = result;
            activity.runOnUiThread(() -> reply.send(id, response));
        });
    }

    private static JSONObject value(String key, Object value) {
        try {
            return new JSONObject().put(key, value);
        } catch (JSONException ex) {
            throw new IllegalArgumentException(ex);
        }
    }

    private static final class Clip {
        final int id;
        final Uri uri;
        final String name;
        long remaining;
        OutputStream stream;

        Clip(int id, Uri uri, String name, long remaining) {
            this.id = id;
            this.uri = uri;
            this.name = name;
            this.remaining = remaining;
        }
    }
}
