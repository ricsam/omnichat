package io.github.ricsam.omnichat

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.tasks.await

object Push {
    val available = true

    // Don't hand a new workspace/account a token associated with a previous registration.
    // Auto-init stays disabled. On a new opt-in we require successful invalidation first.
    suspend fun fresh(): String {
        delete()
        FirebaseInstallations.getInstance().delete().await()
        return current()
    }

    suspend fun current(): String = FirebaseMessaging.getInstance().token.await()
    suspend fun delete() { FirebaseMessaging.getInstance().deleteToken().await() }
}

private const val CHANNEL_ID = "messages"

class MessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        // The signed-in foreground client will read the *current* token and reconcile
        // only after checking consent and /me. Never forward a delayed callback token.
        (application as OmnichatApp).tokenChanges.trySend(Unit)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val target = PushTarget.parse(message.data::get) ?: return
        // Until the app presents rings itself, a ring shows like any huddle alert, and the stop
        // that follows when someone answers, declines or the huddle ends shows nothing.
        if (target.silent) return
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        if (!manager.areNotificationsEnabled()) return
        (application as OmnichatApp).sessions.ifCurrent(target) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Messages", NotificationManager.IMPORTANCE_DEFAULT))
            val route = Intent(this, NotificationEntry::class.java)
                .setAction(target.messageId)
                .putExtra("server", target.server)
                .putExtra("userId", target.userId)
                .putExtra("conversationId", target.conversationId)
                .putExtra("messageId", target.messageId)
                .putExtra("kind", target.kind)
            target.threadRootId?.let { route.putExtra("threadRootId", it) }
            val tap = PendingIntent.getActivity(this, 0, route,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val notification = Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.mark)
                .setContentTitle("Omnichat")
                .setContentText(target.text)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build()
            manager.notify(target.conversationId, 1, notification)
        }
    }
}

// The exported launcher ignores intent contents. Only this non-exported activity can
// deliver a route, which is checked again after restoring the session in MainActivity.
class NotificationEntry : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        PushTarget.parse(intent::getStringExtra)?.let { target ->
            (application as OmnichatApp).taps.trySend(target)
            startActivity(Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        }
        finish()
    }
}
