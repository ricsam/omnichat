package io.github.ricsam.omnichat

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Instant
import android.app.Person as CallPerson

private const val CHANNEL = "huddle-calls"
private const val RING_ID = 2
private const val RECEIVED_AT = "receivedAt"
// The caller the ring shows, so the incoming huddle screen names them at once.
private const val CALLER = "caller"
private const val SHOW = "io.github.ricsam.omnichat.RING_SHOW/"
private const val ANSWER = "io.github.ricsam.omnichat.RING_ANSWER/"
private const val DECLINE = "io.github.ricsam.omnichat.RING_DECLINE/"

// Declines that must outlive the screen or receiver that started them.
private val ringScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

// Incoming huddles: a ringing call notification and a full-screen screen, for `ring` pushes that
// passed the server, account and consent check. See docs/push.md "Huddle rings".
internal object Ringer {
    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    // Whether rings can ring: notifications and the huddle call channel are on.
    fun canRing(context: Context): Boolean {
        channel(context)
        val manager = manager(context)
        return manager.areNotificationsEnabled() &&
            manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun channel(context: Context) {
        val sound = "${ContentResolver.SCHEME_ANDROID_RESOURCE}://${context.packageName}/${R.raw.huddle_ring}".toUri()
        val ringtone = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
        manager(context).createNotificationChannel(NotificationChannel(CHANNEL, "Huddle calls", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Huddles that ring you in direct messages"
            setSound(sound, ringtone)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 1_000, 1_000)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
    }

    fun intent(context: Context, target: Class<*>, action: String, ring: PushTarget, receivedAt: Long, caller: String): Intent =
        Intent(context, target).setAction(action + ring.messageId)
            .putExtra("server", ring.server)
            .putExtra("userId", ring.userId)
            .putExtra("conversationId", ring.conversationId)
            .putExtra("messageId", ring.messageId)
            .putExtra("kind", ring.kind)
            .putExtra(RECEIVED_AT, receivedAt)
            .putExtra(CALLER, caller)

    // An incoming call: rings insistently, as a ringtone, until answered, declined, stopped or 30
    // seconds after the push arrived. Showing it again changes the caller without ringing anew.
    // Callers hold the ring book's lock (ifRinging), so no ending slips in before it shows.
    fun show(context: Context, ring: PushTarget, caller: String, receivedAt: Long) {
        val remaining = RING_MS - (SystemClock.elapsedRealtime() - receivedAt)
        if (remaining <= 0) return
        channel(context)
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val screen = PendingIntent.getActivity(context, 0, intent(context, IncomingCallActivity::class.java, SHOW, ring, receivedAt, caller), flags)
        val answer = PendingIntent.getActivity(context, 0, intent(context, IncomingCallActivity::class.java, ANSWER, ring, receivedAt, caller), flags)
        val decline = PendingIntent.getBroadcast(context, 0, intent(context, RingReceiver::class.java, DECLINE, ring, receivedAt, caller), flags)
        val icon = Icon.createWithResource(context, R.drawable.mark)
        val builder = Notification.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.mark)
            .setContentTitle(caller)
            .setContentText("Incoming huddle")
            .setCategory(Notification.CATEGORY_CALL)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setTimeoutAfter(remaining)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(screen)
            .setFullScreenIntent(screen, true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val person = CallPerson.Builder().setName(caller).setImportant(true).build()
            builder.setStyle(Notification.CallStyle.forIncomingCall(person, decline, answer))
        } else {
            builder.addAction(Notification.Action.Builder(icon, "Decline", decline).build())
            builder.addAction(Notification.Action.Builder(icon, "Answer", answer).build())
        }
        val notification = builder.build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        manager(context).notify(ring.messageId, RING_ID, notification)
    }

    fun cancel(context: Context, noticeId: String) {
        manager(context).cancel(noticeId, RING_ID)
    }

    // End a ring that still rings: ring-stop, a ring decision or the screen closing.
    fun stop(context: Context, app: OmnichatApp, noticeId: String) {
        if (app.rings.stop(noticeId)) cancel(context, noticeId)
    }

    // A ring push: ring at once, as the caller an encrypted push names (else "Omnichat huddle"),
    // then check the notice and name the caller from it. Runs on the messaging service's thread,
    // within its time limit.
    fun ring(context: Context, app: OmnichatApp, ring: PushTarget, session: Session) {
        val origin = Origin.parse(session.server) ?: return
        val receivedAt = SystemClock.elapsedRealtime()
        if (!app.rings.ring(ring.messageId)) return
        val named = ring.caller ?: RING_PLACEHOLDER
        app.rings.ifRinging(ring.messageId) { show(context, ring, named, receivedAt) }
        val check = runBlocking {
            withTimeoutOrNull(8_000) {
                try {
                    checkRing(Api(origin, session), ring.conversationId, ring.messageId, session.userId, null,
                        Instant::now) { SystemClock.elapsedRealtime() - receivedAt }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
            }
        } ?: return // Unknown for now: the screen checks again, and the ring times out by itself.
        if (check.end != null) return stop(context, app, ring.messageId)
        val caller = ringCaller(check.notice, check.room, check.people, session.userId).takeIf { it != RING_PLACEHOLDER } ?: named
        if (caller != named) app.rings.ifRinging(ring.messageId) { show(context, ring, caller, receivedAt) }
    }

    // Best effort, like the web client: the ring has stopped either way.
    fun decline(app: OmnichatApp, ring: PushTarget, done: () -> Unit = {}) {
        ringScope.launch {
            try {
                val session = app.sessions.matching(ring) ?: return@launch
                val origin = Origin.parse(session.server) ?: return@launch
                withTimeoutOrNull(8_000) {
                    try {
                        Api(origin, session).decline(ring.messageId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                }
            } finally {
                done()
            }
        }
    }
}

// Decline from the notification. Not exported: only the ring notification's intent reaches it.
class RingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as OmnichatApp
        val ring = PushTarget.parse(intent::getStringExtra)
            ?.takeIf { it.kind == PushTarget.RING && intent.action == DECLINE + it.messageId } ?: return
        val declined = app.rings.decline(ring.messageId)
        Ringer.cancel(context, ring.messageId)
        if (!declined) return
        val pending = goAsync()
        Ringer.decline(app, ring) { pending.finish() }
    }
}

// The full-screen incoming huddle, over the lock screen. It checks the huddle again while visible
// and closes once the ring should stop. Not exported: only the ring notification opens it.
class IncomingCallActivity : ComponentActivity() {
    private val app get() = application as OmnichatApp
    private var ring: PushTarget? = null
    private var receivedAt = 0L
    private var seen: RingCheck? = null
    // The caller the notification shows, once a check named them.
    private var posted: String? = null
    private var caller by mutableStateOf(RING_PLACEHOLDER)
    private var detail by mutableStateOf("Incoming huddle")
    private var answering by mutableStateOf(false)
    // Answer from the notification: act once this screen is resumed, so it can ask to unlock.
    private var answerOnResume = false
    private val listener: () -> Unit = {
        runOnUiThread { ring?.let { if (!answering && !app.rings.ringing(it.messageId)) finish() } }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        wake()
        if (!accept(intent)) {
            finish()
            return
        }
        app.rings.listen(listener)
        setContent {
            OmnichatTheme { IncomingHuddle(caller, detail, answering, ::decline, ::answer) }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    check()
                    // Every few seconds, and exactly when the 30 seconds are up.
                    delay((RING_MS - (SystemClock.elapsedRealtime() - receivedAt)).coerceIn(100L, 2_500L))
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // A stale intent doesn't close a ring that still rings.
        if (!accept(intent) && ring?.let { app.rings.ringing(it.messageId) } != true) finish()
    }

    override fun onResume() {
        super.onResume()
        if (answerOnResume) {
            answerOnResume = false
            answer()
        }
    }

    override fun onDestroy() {
        app.rings.unlisten(listener)
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun wake() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    // False when there is nothing to show: not a ring of the signed-in account, or over.
    private fun accept(intent: Intent): Boolean {
        val next = PushTarget.parse(intent::getStringExtra)?.takeIf { it.kind == PushTarget.RING } ?: return false
        val answer = intent.action == ANSWER + next.messageId
        if (!answer && intent.action != SHOW + next.messageId) return false
        val at = intent.getLongExtra(RECEIVED_AT, 0L)
        if (SystemClock.elapsedRealtime() - at !in 0 until RING_MS || app.sessions.matching(next) == null) return false
        // After the process restarted, the notification still knows the ring.
        if (app.rings.state(next.messageId) == null) app.rings.ring(next.messageId)
        if (!app.rings.ringing(next.messageId)) return false
        if (ring?.messageId != next.messageId) {
            ring = next
            receivedAt = at
            seen = null
            // What the ring notification shows: the caller an encrypted push named, until a check.
            val named = intent.getStringExtra(CALLER)?.takeIf { it.isNotBlank() }
            posted = named
            caller = named ?: RING_PLACEHOLDER
            detail = "Incoming huddle"
        }
        if (answer) answerOnResume = true
        return true
    }

    private suspend fun check() {
        val current = ring ?: return
        if (answering) return
        val session = withContext(Dispatchers.IO) { app.sessions.matching(current) } ?: return stop(current)
        val origin = Origin.parse(session.server) ?: return stop(current)
        if (SystemClock.elapsedRealtime() - receivedAt >= RING_MS) return stop(current)
        val result = try {
            checkRing(Api(origin, session), current.conversationId, current.messageId, session.userId, seen,
                Instant::now) { SystemClock.elapsedRealtime() - receivedAt }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return // Keep ringing; the next check or the 30-second limit decides.
        }
        if (ring !== current || answering) return
        seen = result
        if (result.end != null) return stop(current)
        val notice = result.notice ?: return
        caller = ringAuthor(notice, result.people)
        detail = ringDetail(notice, result.room, result.people, session.userId)
        val name = ringCaller(notice, result.room, result.people, session.userId)
        if (name != posted) {
            posted = name
            app.rings.ifRinging(current.messageId) { Ringer.show(this, current, name, receivedAt) }
        }
    }

    private fun stop(current: PushTarget) {
        Ringer.stop(this, app, current.messageId)
        finish()
    }

    private fun decline() {
        val current = ring ?: return finish()
        if (app.rings.decline(current.messageId)) Ringer.decline(app, current)
        Ringer.cancel(this, current.messageId)
        finish()
    }

    private fun answer() {
        val current = ring ?: return finish()
        if (answering) return
        val session = app.sessions.matching(current) ?: return stop(current)
        answering = true
        if (!app.rings.answer(current.messageId)) {
            answering = false
            return finish()
        }
        Ringer.cancel(this, current.messageId)
        app.calls.answer(session, current.conversationId)
        val main = Intent(this, MainActivity::class.java).setAction(CallService.SHOW_CALL)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) {
            startActivity(main)
            finish()
            return
        }
        // The huddle already runs; unlocking shows it in the app.
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() {
                startActivity(main)
                finish()
            }

            override fun onDismissCancelled() = finish()
            override fun onDismissError() = finish()
        })
    }
}

@Composable
private fun IncomingHuddle(caller: String, detail: String, answering: Boolean, decline: () -> Unit, answer: () -> Unit) {
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().safeDrawingPadding().padding(32.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.SpaceBetween) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Spacer(Modifier.height(48.dp))
                Avatar(caller, 96.dp)
                Text(caller, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                Text(if (answering) "Joining…" else detail, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            Row(Modifier.fillMaxWidth().padding(bottom = 24.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
                Button(decline, Modifier.heightIn(min = 56.dp), enabled = !answering, shape = control,
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError)) { Text("Decline") }
                Button(answer, Modifier.heightIn(min = 56.dp), enabled = !answering, shape = control) { Text("Answer") }
            }
        }
    }
}
