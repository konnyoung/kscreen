package br.com.kennyy.kscreen;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

public final class MainActivity extends Activity implements CaptureService.Listener {
    private static final Uri SERVER = Uri.parse(BuildConfig.SERVER);
    private static final int PICK_CAPTURE = 1;
    private static final int CAPTURE_PERMISSIONS = 2;
    private static final int WEB_PERMISSIONS = 3;
    private static final int PICK_FILE = 4;
    private static final int BACKGROUND = 0xff0b0c0e;

    private FrameLayout container;
    private WebView browser;
    private ClipStore clips;
    private JavaScriptReplyProxy page;
    private PermissionRequest webPermission;
    private ValueCallback<Uri[]> filePicker;
    private Dialog popup;
    private int pendingCapture;
    private int captureInPicker;
    private int activeCapture;
    private int resolution;
    private int fps;
    private boolean withAudio;
    private boolean webPermissionPending;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        container = new FrameLayout(this);
        container.setBackgroundColor(BACKGROUND);
        if (Build.VERSION.SDK_INT >= 35) {
            container.setOnApplyWindowInsetsListener((view, insets) -> {
                var safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(container);
        clips = new ClipStore(this);
        CaptureService.listener = this;
        createBrowser();
        openInvite(getIntent(), true);
    }

    private void createBrowser() {
        browser = new WebView(this);
        configure(browser);
        browser.getSettings().setSupportMultipleWindows(true);
        browser.setWebViewClient(new PageClient(false));
        browser.setWebChromeClient(new Chrome());
        CookieManager.getInstance().setAcceptThirdPartyCookies(browser, false);

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
            WebViewCompat.addWebMessageListener(browser, "kscreenAndroidHost", Collections.singleton(BuildConfig.SERVER),
                    (view, message, origin, mainFrame, reply) -> {
                        if (view != browser || !mainFrame || !isServer(origin) || !appPage(view.getUrl())) return;
                        page = reply;
                        ClipStore.Reply clipReply = (id, result) -> sendClipReply(reply, id, result);
                        if (message.getType() == WebMessageCompat.TYPE_STRING) receive(message.getData(), clipReply);
                        else if (message.getType() == WebMessageCompat.TYPE_ARRAY_BUFFER) clips.write(message.getArrayBuffer(), clipReply);
                    });
        }
        container.addView(browser, new FrameLayout.LayoutParams(-1, -1));
    }

    private void configure(WebView view) {
        view.setBackgroundColor(BACKGROUND);
        var settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " kScreenAndroid/" + BuildConfig.VERSION_NAME);
    }

    private static boolean isServer(Uri uri) {
        return uri != null && "https".equals(uri.getScheme())
                && SERVER.getHost().equalsIgnoreCase(uri.getHost())
                && (uri.getPort() == -1 ? 443 : uri.getPort())
                    == (SERVER.getPort() == -1 ? 443 : SERVER.getPort())
                && uri.getUserInfo() == null;
    }

    private static boolean appPage(String url) {
        if (url == null) return false;
        Uri uri = Uri.parse(url);
        return isServer(uri) && ("/".equals(uri.getPath()) || "/index.html".equals(uri.getPath()));
    }

    private void receive(String text, ClipStore.Reply clipReply) {
        if (text == null || text.length() > 8192) return;
        try {
            JSONObject message = new JSONObject(text);
            int id = message.optInt("id");
            switch (message.optString("type")) {
                case "start" -> askForCapture(id, message);
                case "stop" -> {
                    if (pendingCapture == id) pendingCapture = 0;
                    if (activeCapture == id) {
                        activeCapture = 0;
                        stopService(new Intent(this, CaptureService.class));
                    }
                }
                case "quality" -> CaptureService.quality(id, message.optInt("resolution"), message.optInt("fps"));
                case "keyframe" -> CaptureService.keyframe(id);
                case "ack" -> CaptureService.acknowledge(id, message.optInt("packetType"));
                case "share" -> {
                    Uri link = Uri.parse(message.optString("url"));
                    if (isServer(link)) {
                        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
                                .putExtra(Intent.EXTRA_TEXT, link.toString());
                        startActivity(Intent.createChooser(send, null));
                    }
                }
                case "copy" -> getSystemService(ClipboardManager.class).setPrimaryClip(
                        ClipData.newPlainText("kScreen", message.optString("text")));
                case "clipBegin", "clipEnd", "clipAbort", "clipOpen", "clipBrowse" -> clips.command(message, clipReply);
                default -> { }
            }
        } catch (JSONException ignored) {
            // Messages have a fixed JSON envelope.
        }
    }

    private void sendClipReply(JavaScriptReplyProxy reply, int id, JSONObject result) {
        try {
            reply.postMessage(new JSONObject().put("id", id).put("type", "reply").put("result", result).toString());
        } catch (JSONException | IllegalStateException ignored) { }
    }

    private void askForCapture(int id, JSONObject message) {
        if (id <= 0) return;
        if (pendingCapture != 0 || captureInPicker != 0 || webPermissionPending) {
            event(id, "error", localized("Já existe um pedido de permissão aberto.", "A permission request is already open."));
            return;
        }
        pendingCapture = id;
        fps = message.optInt("fps", 30);
        resolution = message.optInt("resolution", 720);
        boolean[] audio = {message.optBoolean("audio", true)};
        new AlertDialog.Builder(this)
                .setTitle(localized("Compartilhar tela", "Share screen"))
                .setMultiChoiceItems(new String[]{localized("Incluir áudio dos apps compatíveis", "Include audio from supported apps")},
                        audio, (dialog, which, checked) -> audio[0] = checked)
                .setPositiveButton(localized("Continuar", "Continue"), (dialog, which) -> {
                    if (pendingCapture != id) return;
                    withAudio = audio[0];
                    List<String> missing = new ArrayList<>();
                    if (withAudio && !allowed(Manifest.permission.RECORD_AUDIO)) missing.add(Manifest.permission.RECORD_AUDIO);
                    if (Build.VERSION.SDK_INT >= 33 && !allowed(Manifest.permission.POST_NOTIFICATIONS)
                            && !getPreferences(MODE_PRIVATE).getBoolean("askedNotifications", false)) {
                        getPreferences(MODE_PRIVATE).edit().putBoolean("askedNotifications", true).apply();
                        missing.add(Manifest.permission.POST_NOTIFICATIONS);
                    }
                    if (missing.isEmpty()) openSystemPicker();
                    else requestPermissions(missing.toArray(new String[0]), CAPTURE_PERMISSIONS);
                })
                .setNegativeButton(android.R.string.cancel, (dialog, which) -> cancelPicker(id))
                .setOnCancelListener(dialog -> cancelPicker(id))
                .show();
    }

    private void cancelPicker(int id) {
        if (pendingCapture != id) return;
        pendingCapture = 0;
        event(id, "cancelled", null);
    }

    private boolean allowed(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void openSystemPicker() {
        if (pendingCapture == 0) return;
        captureInPicker = pendingCapture;
        var manager = getSystemService(MediaProjectionManager.class);
        try {
            startActivityForResult(manager.createScreenCaptureIntent(), PICK_CAPTURE);
        } catch (RuntimeException ex) {
            int id = captureInPicker;
            captureInPicker = pendingCapture = 0;
            event(id, "error", localized("O seletor de tela do Android está indisponível.", "The Android screen picker is unavailable."));
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK_CAPTURE) {
            int id = captureInPicker;
            captureInPicker = 0;
            if (pendingCapture != id || id == 0) return;
            if (result != RESULT_OK || data == null) {
                cancelPicker(id);
                return;
            }
            pendingCapture = 0;
            activeCapture = id;
            try {
                startForegroundService(new Intent(this, CaptureService.class)
                        .putExtra("id", id).putExtra("consent", data)
                        .putExtra("resolution", resolution).putExtra("fps", fps)
                        .putExtra("audio", withAudio && allowed(Manifest.permission.RECORD_AUDIO)));
            } catch (RuntimeException ex) {
                activeCapture = 0;
                event(id, "error", localized("O Android não iniciou a captura.", "Android could not start capture."));
            }
        } else if (request == PICK_FILE && filePicker != null) {
            filePicker.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            filePicker = null;
        }
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (request == CAPTURE_PERMISSIONS) openSystemPicker();
        if (request == WEB_PERMISSIONS) {
            webPermissionPending = false;
            if (webPermission != null) finishWebPermission(webPermission);
        }
    }

    private void finishWebPermission(PermissionRequest request) {
        webPermission = null;
        String[] allowed = Arrays.stream(request.getResources()).filter(resource ->
                (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource) && allowed(Manifest.permission.RECORD_AUDIO))
                || (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource) && allowed(Manifest.permission.CAMERA)))
                .toArray(String[]::new);
        if (allowed.length == 0) request.deny();
        else request.grant(allowed);
    }

    @Override
    public void event(int id, String type, String message) {
        if (activeCapture == id && ("error".equals(type) || "ended".equals(type))) activeCapture = 0;
        if (page == null) return;
        try {
            page.postMessage(new JSONObject().put("id", id).put("type", type)
                    .put("message", message).toString());
        } catch (JSONException | IllegalStateException ignored) { }
    }

    @Override
    public void packet(byte[] bytes) {
        if (page == null) return;
        try {
            page.postMessage(bytes);
        } catch (IllegalStateException ignored) { }
    }

    private void resetPage() {
        page = null;
        clips.reset();
        pendingCapture = 0;
        if (activeCapture != 0) stopService(new Intent(this, CaptureService.class));
        activeCapture = 0;
        if (webPermission != null) webPermission.deny();
        webPermission = null;
    }

    private static boolean discord(Uri uri) {
        return "https".equals(uri.getScheme()) && uri.getPort() == -1 && uri.getUserInfo() == null
                && ("discord.com".equals(uri.getHost()) || "www.discord.com".equals(uri.getHost()));
    }

    private void launchLink(Uri uri) {
        if (!"https".equals(uri.getScheme()) && !"http".equals(uri.getScheme())) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) { }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openInvite(intent, false);
    }

    private void openInvite(Intent intent, boolean initial) {
        Uri uri = intent.getData();
        String room = isServer(uri) && "/".equals(uri.getPath()) ? uri.getQueryParameter("room") : null;
        if (uri != null && "kscreen".equals(uri.getScheme()) && "room".equals(uri.getHost())
                && uri.getPathSegments().size() == 1) room = uri.getLastPathSegment();
        if (room != null && room.matches("[a-zA-Z0-9-]{4,32}")) {
            browser.loadUrl(BuildConfig.SERVER + "/?room=" + room);
        } else if (initial) {
            browser.loadUrl(BuildConfig.SERVER + "/");
        }
    }

    @Override
    public void onBackPressed() {
        if (browser.canGoBack() && !isServer(Uri.parse(browser.getUrl() == null ? "" : browser.getUrl()))) {
            browser.goBack();
            return;
        }
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (popup != null) popup.dismiss();
        resetPage();
        clips.destroy();
        if (CaptureService.listener == this) CaptureService.listener = null;
        browser.destroy();
        super.onDestroy();
    }

    private String localized(String pt, String en) {
        return getResources().getConfiguration().getLocales().get(0).getLanguage().equals("pt") ? pt : en;
    }

    private final class PageClient extends WebViewClient {
        private final boolean secondary;

        PageClient(boolean secondary) {
            this.secondary = secondary;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            Uri uri = request.getUrl();
            if (isServer(uri) || (!secondary && discord(uri))) return false;
            launchLink(uri);
            if (secondary && popup != null) popup.dismiss();
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            if (!secondary) resetPage();
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!isServer(uri) || !"GET".equals(request.getMethod())) return null;
            String path = uri.getPath();
            if (path == null || path.contains("..") || path.contains("\\") || path.startsWith("/api/")) return null;
            if (path.isEmpty() || path.equals("/")) path = "/index.html";
            try {
                InputStream file = getAssets().open("kscreen" + path);
                String extension = MimeTypeMap.getFileExtensionFromUrl(path);
                String mime = switch (extension) {
                    case "js", "mjs" -> "application/javascript";
                    case "wasm" -> "application/wasm";
                    case "ogg" -> "audio/ogg";
                    case "svg" -> "image/svg+xml";
                    default -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
                };
                return new WebResourceResponse(mime == null ? "application/octet-stream" : mime, null, file);
            } catch (IOException ignored) {
                return null;
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (secondary) {
                if (popup != null) popup.dismiss();
            } else {
                resetPage();
                container.removeView(browser);
                browser.destroy();
                createBrowser();
                openInvite(getIntent(), true);
            }
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest request) {
            if (!isServer(request.getOrigin()) || webPermission != null || webPermissionPending
                    || pendingCapture != 0 || captureInPicker != 0) {
                request.deny();
                return;
            }
            List<String> missing = new ArrayList<>();
            for (String resource : request.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource) && !allowed(Manifest.permission.RECORD_AUDIO)) {
                    missing.add(Manifest.permission.RECORD_AUDIO);
                }
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource) && !allowed(Manifest.permission.CAMERA)) {
                    missing.add(Manifest.permission.CAMERA);
                }
            }
            if (missing.isEmpty()) finishWebPermission(request);
            else {
                webPermission = request;
                webPermissionPending = true;
                requestPermissions(missing.toArray(new String[0]), WEB_PERMISSIONS);
            }
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (webPermission == request) webPermission = null;
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            callback.invoke(origin, false, false);
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (!isServer(Uri.parse(view.getUrl() == null ? "" : view.getUrl()))) return false;
            if (filePicker != null) filePicker.onReceiveValue(null);
            filePicker = callback;
            try {
                startActivityForResult(params.createIntent(), PICK_FILE);
            } catch (ActivityNotFoundException ex) {
                filePicker = null;
                callback.onReceiveValue(null);
            }
            return true;
        }

        @Override
        public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, Message result) {
            if (!gesture || !isServer(Uri.parse(view.getUrl() == null ? "" : view.getUrl())) || popup != null) return false;
            WebView secondary = new WebView(MainActivity.this);
            configure(secondary);
            secondary.setWebViewClient(new PageClient(true));
            Dialog sheet = new Dialog(MainActivity.this, android.R.style.Theme_Material_NoActionBar);
            popup = sheet;
            sheet.setContentView(secondary);
            sheet.setOnDismissListener(ignored -> {
                popup = null;
                secondary.destroy();
            });
            secondary.setWebChromeClient(new WebChromeClient() {
                @Override
                public void onCloseWindow(WebView window) {
                    sheet.dismiss();
                }
            });
            ((WebView.WebViewTransport) result.obj).setWebView(secondary);
            result.sendToTarget();
            sheet.show();
            return true;
        }
    }
}
