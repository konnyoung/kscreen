package br.com.kennyy.kscreen.nativeclient

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat

internal class NativeActivity : ComponentActivity() {
    private val model by viewModels<RoomModel>()
    private var permissionAction: (() -> Unit)? = null

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val action = permissionAction
        permissionAction = null
        if (allowed) action?.invoke()
    }

    private val projection = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) result.data?.let(model::startScreen)
    }

    // The screen's sound is captured with the microphone permission (Android asks it for any
    // audio capture). Asked once before sharing; without it the screen goes without sound.
    private val shareAudio = registerForActivityResult(ActivityResultContracts.RequestPermission()) { launchProjection() }

    private fun launchProjection() {
        projection.launch(getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent())
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val bars = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
        setContent {
            KScreen(
                model = model,
                open = { uri -> startActivity(Intent(Intent.ACTION_VIEW, uri)) },
                askMic = { withPermission(Manifest.permission.RECORD_AUDIO, model::mic) },
                askCamera = { withPermission(Manifest.permission.CAMERA, model::cam) },
                shareScreen = {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) launchProjection()
                    else shareAudio.launch(Manifest.permission.RECORD_AUDIO)
                },
                invite = { room ->
                    val url = BuildConfig.SERVER + "/?room=" + room
                    startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url), null))
                }
            )
        }
        loadInvite(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        loadInvite(intent)
    }

    override fun onStart() {
        super.onStart()
        model.setPlaybackForeground(true)
    }

    override fun onStop() {
        model.setPlaybackForeground(false)
        super.onStop()
    }

    private fun loadInvite(intent: Intent) {
        val uri = intent.data ?: return
        val base = Uri.parse(BuildConfig.SERVER)
        val code = when {
            uri.scheme == "kscreen" && uri.host == "room" && uri.pathSegments.size == 1 -> uri.lastPathSegment
            uri.scheme == base.scheme && uri.host == base.host && uri.port == base.port && uri.userInfo == null -> uri.getQueryParameter("room")
            else -> null
        }
        code?.let(model::invite)
    }

    private fun withPermission(name: String, run: () -> Unit) {
        if (ContextCompat.checkSelfPermission(this, name) == PackageManager.PERMISSION_GRANTED) run()
        else {
            permissionAction = run
            permission.launch(name)
        }
    }
}
