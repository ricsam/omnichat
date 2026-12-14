package io.github.ricsam.omnichat

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.os.Build
import android.os.IBinder
import android.app.Person as CallPerson

private const val ONGOING_CHANNEL = "huddle-ongoing"
private const val ONGOING_ID = 3

/**
 * Keeps an active huddle running with the screen off or the app in the background, and shows it
 * as an ongoing call with Hang up and Mute. CallController owns the LiveKit room; this service
 * lives as long as its call. Not exported: only this app's own intents reach it. Main thread only.
 */
class CallService : Service() {
    private val calls get() = (application as OmnichatApp).calls
    // The foreground service types granted; null while not in the foreground.
    private var types: Int? = null
    // Set once this service ends with its call; otherwise Android is stopping a live call.
    private var finishing = false
    private var lastStart = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
    }

    override fun onDestroy() {
        if (running === this) running = null
        // Android stopped the service while a huddle was on: don't keep it running unseen.
        if (!finishing) calls.leave()
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStart = startId
        when (intent?.action) {
            HANG_UP -> calls.leave()
            MUTE -> calls.setMuted(true)
            UNMUTE -> calls.setMuted(false)
            else -> {
                // Started with startForegroundService for a new huddle: enter the foreground first,
                // as Android requires, even if that huddle already ended.
                finishing = false
                if (types == null && !enter() && calls.call != null) {
                    calls.leave()
                    calls.ended = "Android didn’t allow the huddle to keep running. Open Omnichat and try again."
                }
            }
        }
        if (calls.call == null) finish()
        return START_NOT_STICKY
    }

    private fun enter(): Boolean {
        for (wanted in listOf(wanted(), basic())) {
            try {
                val notification = ongoing(this, calls.call)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(ONGOING_ID, notification, wanted)
                else startForeground(ONGOING_ID, notification)
                types = wanted
                return true
            } catch (_: SecurityException) {
                // A permission for the microphone type went away: try as a call without it.
            } catch (_: IllegalStateException) {
                // ForegroundServiceStartNotAllowedException: Android refused it in the background.
                return false
            } catch (_: IllegalArgumentException) {
                return false
            }
        }
        return false
    }

    private fun basic() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL else 0

    // The microphone type lets a huddle keep using the microphone in the background, and needs
    // the permission. Without it the huddle runs as a call this phone only listens to.
    private fun wanted(): Int {
        var wanted = basic()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        ) wanted = wanted or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        return wanted
    }

    // Android 13 and later post the update only with the notification permission, which the app
    // asks for at the first huddle join; without it the ongoing huddle shows only in the list of
    // running apps.
    @SuppressLint("NotificationPermission")
    private fun update() {
        if (types == null || finishing) return
        // A microphone allowed during the huddle (in the app) needs its service type.
        if (types != wanted() && enter()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        try {
            getSystemService(NotificationManager::class.java).notify(ONGOING_ID, ongoing(this, calls.call))
        } catch (_: IllegalArgumentException) {
            // A call notification Android no longer counts as this service's.
        }
    }

    private fun finish() {
        finishing = true
        types = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        // Ignored when a newer start is on its way, such as another huddle joined right away.
        stopSelf(lastStart)
    }

    companion object {
        private const val HANG_UP = "io.github.ricsam.omnichat.HANG_UP"
        private const val MUTE = "io.github.ricsam.omnichat.MUTE"
        private const val UNMUTE = "io.github.ricsam.omnichat.UNMUTE"
        const val SHOW_CALL = "io.github.ricsam.omnichat.SHOW_CALL"

        private var running: CallService? = null

        // From the user's tap, while the app is in the foreground.
        fun start(context: Context): Boolean = try {
            context.startForegroundService(Intent(context, CallService::class.java))
            true
        } catch (_: IllegalStateException) {
            false
        } catch (_: SecurityException) {
            false
        }

        // A service that hasn't reached onStartCommand yet stops itself there, after entering the
        // foreground as Android requires.
        fun stop() {
            running?.finish()
        }

        fun refresh() {
            running?.update()
        }

        private fun ongoing(context: Context, call: CallController.Call?): Notification {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(ONGOING_CHANNEL, "Ongoing huddles", NotificationManager.IMPORTANCE_LOW))
            val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            val open = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java).setAction(SHOW_CALL)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)
            val hangUp = PendingIntent.getService(context, 1, Intent(context, CallService::class.java).setAction(HANG_UP), flags)
            val muted = call?.muted ?: true
            val mute = PendingIntent.getService(context, 2, Intent(context, CallService::class.java)
                .setAction(if (muted) UNMUTE else MUTE), flags)
            val icon = Icon.createWithResource(context, R.drawable.mark)
            val title = call?.heading ?: "Huddle"
            val text = when {
                call == null -> "Leaving the huddle"
                call.phase == CallController.Phase.CONNECTING -> "Connecting…"
                call.phase == CallController.Phase.RECONNECTING -> "Reconnecting…"
                call.muted -> "In the huddle · Muted"
                else -> "In the huddle"
            }
            val builder = Notification.Builder(context, ONGOING_CHANNEL)
                .setSmallIcon(R.drawable.mark)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(open)
                .setCategory(Notification.CATEGORY_CALL)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
            call?.since?.let { builder.setWhen(it).setUsesChronometer(true).setShowWhen(true) }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val person = CallPerson.Builder().setName(title).setImportant(true).build()
                builder.setStyle(Notification.CallStyle.forOngoingCall(person, hangUp))
            } else {
                builder.addAction(Notification.Action.Builder(icon, "Hang up", hangUp).build())
            }
            if (call?.microphone == true && call.phase != CallController.Phase.CONNECTING) {
                builder.addAction(Notification.Action.Builder(icon, if (muted) "Unmute" else "Mute", mute).build())
            }
            return builder.build()
        }
    }
}
