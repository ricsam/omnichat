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
private const val ALERT_ID = 1
// One generic notification stands for every push this phone couldn't read.
private const val UNREADABLE_TAG = "unreadable"
// The texts a conversation's notification shows, oldest first, and how many it keeps.
private const val LINES = "io.github.ricsam.omnichat.LINES"
private const val MAX_LINES = 6

class MessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        // The signed-in foreground client will read the *current* token and reconcile
        // only after checking consent and /me. Never forward a delayed callback token.
        (application as OmnichatApp).tokenChanges.trySend(Unit)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val app = application as OmnichatApp
        val data = message.data
        // Encrypted pushes decrypt with the signed-in session's content keys (docs/push-protocol.md).
        val target = when (val received = app.sessions.locked { incoming(data, it, System.currentTimeMillis()) }) {
            Incoming.Ignored -> return
            is Incoming.Unreadable -> return unreadable(app, received.keyId)
            is Incoming.Push -> received.target
        }
        // ring-stop ends a ring this phone still shows, and shows nothing. It never ends a call
        // this phone answered: the server sends it to the answering phone too.
        if (target.silent) {
            if (app.sessions.matching(target) != null) Ringer.stop(this, app, target.messageId)
            return
        }
        if (!allowed()) return
        if (target.kind == PushTarget.RING) {
            val session = app.sessions.matching(target) ?: return
            // While this phone is in a huddle, or with the huddle call channel off, a ring is an
            // ordinary huddle alert, like the web client's silent card during a huddle.
            if (app.calls.call == null && Ringer.canRing(this)) return Ringer.ring(this, app, target, session)
        }
        app.sessions.ifCurrent(target) { alert(target) }
    }

    private fun allowed(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return false
        return getSystemService(NotificationManager::class.java).areNotificationsEnabled()
    }

    private fun channel(manager: NotificationManager) =
        manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Messages", NotificationManager.IMPORTANCE_DEFAULT))

    // One notification per conversation, and one per thread for replies kept in their thread. With
    // the server's text (encrypted pushes), it lists the latest messages until it is dismissed or
    // tapped; plaintext pushes say only "New message" or "Huddle started". Private: a secure lock
    // screen hides the text.
    private fun alert(target: PushTarget) {
        val manager = getSystemService(NotificationManager::class.java)
        channel(manager)
        val route = Intent(this, NotificationEntry::class.java)
            .setAction(target.messageId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra("server", target.server)
            .putExtra("userId", target.userId)
            .putExtra("conversationId", target.conversationId)
            .putExtra("messageId", target.messageId)
            .putExtra("kind", target.kind)
        target.threadRootId?.let { route.putExtra("threadRootId", it) }
        val tap = PendingIntent.getActivity(this, 0, route,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.mark)
            .setContentTitle(target.heading)
            .setContentText(target.message)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(tap)
            .setAutoCancel(true)
        if (target.body != null) {
            val shown = manager.activeNotifications.firstOrNull { it.tag == target.notificationTag && it.id == ALERT_ID }
            val lines = (shown?.notification?.extras?.getStringArrayList(LINES).orEmpty() + target.message).takeLast(MAX_LINES)
            builder.addExtras(Bundle().apply { putStringArrayList(LINES, ArrayList(lines)) })
            if (lines.size == 1) builder.setStyle(Notification.BigTextStyle().bigText(target.message))
            else builder.setStyle(Notification.InboxStyle().also { style -> lines.forEach { style.addLine(it) } }).setNumber(lines.size)
        }
        manager.notify(target.notificationTag, ALERT_ID, builder.build())
    }

    // An alert for this session that didn't decrypt: say only that there is something new, if
    // the key it names is still this session's.
    private fun unreadable(app: OmnichatApp, keyId: String) {
        if (!allowed()) return
        app.sessions.locked { session ->
            if (session?.pushToken == null || !session.current() || session.contentKey(keyId, System.currentTimeMillis()) == null) {
                return@locked
            }
            val manager = getSystemService(NotificationManager::class.java)
            channel(manager)
            val open = PendingIntent.getActivity(this, 0,
                Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            manager.notify(UNREADABLE_TAG, ALERT_ID, Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.mark)
                .setContentTitle("Omnichat")
                .setContentText("New notification")
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build())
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
