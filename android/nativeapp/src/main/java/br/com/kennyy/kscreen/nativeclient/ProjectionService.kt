package br.com.kennyy.kscreen.nativeclient

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeout

internal class ProjectionService : Service() {
    companion object {
        private const val CHANNEL = "projection"
        private const val STOP = "stop_projection"
        private var starting: CompletableDeferred<Unit>? = null
        private var onStop: (() -> Unit)? = null

        fun notice(context: Context, stop: PendingIntent? = null): Notification {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "Compartilhamento de tela", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(context, 0, Intent(context, NativeActivity::class.java),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            return Notification.Builder(context, CHANNEL)
                .setContentTitle("kScreen está compartilhando sua tela")
                .setSmallIcon(R.drawable.ic_projection)
                .setContentIntent(open)
                .setOngoing(true)
                .apply { if (stop != null) addAction(Notification.Action.Builder(null, "Parar", stop).build()) }
                .build()
        }

        suspend fun begin(context: Context, stopped: () -> Unit) {
            val ready = CompletableDeferred<Unit>()
            starting = ready
            onStop = stopped
            try {
                context.startForegroundService(Intent(context, ProjectionService::class.java))
                withTimeout(6000) { ready.await() }
            } catch (error: Exception) {
                finish(context)
                throw error
            } finally {
                if (starting === ready) starting = null
            }
        }

        fun finish(context: Context) {
            onStop = null
            context.stopService(Intent(context, ProjectionService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            val stop = PendingIntent.getService(this, 0, Intent(this, ProjectionService::class.java).setAction(STOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            startForeground(9, notice(this, stop), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            starting?.complete(Unit)
        } catch (error: Exception) {
            starting?.completeExceptionally(error)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        val callback = onStop
        onStop = null
        callback?.invoke()
        super.onDestroy()
    }
}
