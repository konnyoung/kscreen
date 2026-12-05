package br.com.kennyy.kscreen.nativeclient

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeout

/**
 * Keeps a call alive while the app is minimized or the screen is locked, like a phone call app.
 *
 * Android stops the camera, the microphone and the network of an app in the background unless a
 * foreground service of the matching type runs. The types follow the call: media playback (the
 * voices) always, microphone once its permission is granted, camera while it is on and media
 * projection while the screen is shared. Before, the camera froze a few seconds after leaving
 * the app. A partial wake lock and a Wi-Fi lock keep the CPU and the Wi-Fi awake with the screen off.
 *
 * Camera and microphone types can only be added while the app is in front (Android 14), so the
 * service is updated on the user's own actions (joining, turning the camera on, sharing).
 */
internal class CallService : Service() {
    data class Want(val room: String? = null, val microphone: Boolean = false, val camera: Boolean = false,
        val projection: Boolean = false)

    companion object {
        private const val TAG = "CallService"
        private const val CHANNEL = "call"
        private const val ID = 9
        private const val STOP_SHARE = "stop_share"
        private const val LEAVE = "leave"
        private var wanted = Want()
        private var running: CallService? = null
        private var starting: CompletableDeferred<Unit>? = null
        /** Notification buttons. */
        var stopShare: (() -> Unit)? = null
        var leave: (() -> Unit)? = null

        /** Brings the service in line with the call; suspends until Android accepted the types. */
        suspend fun sync(context: Context, want: Want) {
            wanted = want
            val service = running
            if (want.room == null) {
                if (service != null || starting != null) context.stopService(Intent(context, CallService::class.java))
                return
            }
            if (service != null) {
                service.promote()
                return
            }
            val ready = starting ?: CompletableDeferred<Unit>().also {
                starting = it
                context.startForegroundService(Intent(context, CallService::class.java))
            }
            try {
                withTimeout(6000) { ready.await() }
            } finally {
                if (starting === ready) starting = null
            }
        }

        /** The notification LiveKit shows for its own screen-capture service (SFU rooms). */
        fun notice(context: Context): Notification = build(context, wanted.copy(projection = true), withActions = false)

        private fun build(context: Context, want: Want, withActions: Boolean): Notification {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "Chamada", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(context, 0, Intent(context, NativeActivity::class.java),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            fun action(name: String) = PendingIntent.getService(context, name.hashCode(),
                Intent(context, CallService::class.java).setAction(name), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            return Notification.Builder(context, CHANNEL)
                .setContentTitle(if (want.projection) "Compartilhando sua tela" else "Em chamada no kScreen")
                .setContentText(want.room?.let { "Sala $it" })
                .setSmallIcon(R.drawable.ic_projection)
                .setContentIntent(open)
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_CALL)
                .apply {
                    if (withActions) {
                        if (want.projection) addAction(Notification.Action.Builder(null, "Parar de compartilhar", action(STOP_SHARE)).build())
                        addAction(Notification.Action.Builder(null, "Sair da sala", action(LEAVE)).build())
                    }
                }
                .build()
        }
    }

    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "kScreen:call").apply { setReferenceCounted(false); acquire() }
        @Suppress("DEPRECATION")
        wifi = getSystemService(WifiManager::class.java)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "kScreen:call").apply { setReferenceCounted(false); acquire() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            STOP_SHARE -> stopShare?.invoke()
            LEAVE -> leave?.invoke()
            else -> {
                val ready = starting
                try {
                    promote()
                    ready?.complete(Unit)
                } catch (error: Exception) {
                    ready?.completeExceptionally(error)
                }
            }
        }
        return START_NOT_STICKY
    }

    /** startForeground with the types the call needs now. */
    fun promote() {
        val want = wanted
        var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        if (want.microphone) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (want.camera) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        if (want.projection) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        val notice = build(this, want, withActions = true)
        try {
            startForeground(ID, notice, types)
        } catch (error: Exception) {
            // Camera / microphone refused (app in the background): keep the call, without them.
            Log.w(TAG, "Tipos recusados ($types): $error")
            val basic = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                (if (want.projection) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0)
            startForeground(ID, notice, basic)
        }
    }

    override fun onDestroy() {
        running = null
        starting?.completeExceptionally(IllegalStateException("Serviço da chamada encerrado."))
        wake?.takeIf { it.isHeld }?.release()
        wifi?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }
}
