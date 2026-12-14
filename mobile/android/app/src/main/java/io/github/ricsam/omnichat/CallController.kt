package io.github.ricsam.omnichat

import android.Manifest
import android.content.pm.PackageManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.twilio.audioswitch.AudioDevice
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.events.DisconnectReason
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.TrackPublication
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

// Like a phone call: Bluetooth or a headset when connected, else the earpiece until the
// speaker is chosen.
private val phoneRoutes = listOf(
    AudioDevice.BluetoothHeadset::class.java,
    AudioDevice.WiredHeadset::class.java,
    AudioDevice.Earpiece::class.java,
    AudioDevice.Speakerphone::class.java,
)

/**
 * One huddle at a time on this phone, with native audio through LiveKit. It belongs to the app,
 * not a screen, so it outlives activities and can start from an answered ring; CallService keeps
 * the app in the foreground while it lasts. The join protocol is the web client's
 * (frontend/Huddle.tsx): POST /call, connect, POST /call/connected, and POST /call/left after
 * leaving. Main thread only.
 */
class CallController(private val app: OmnichatApp) {
    enum class Phase { CONNECTING, CONNECTED, RECONNECTING }

    data class Call(
        val conversationId: String,
        val me: String,
        val heading: String,
        val direct: Boolean,
        // The other members, for the "Calling …" status of a direct message huddle.
        val others: List<String>,
        // Whether Android lets the huddle use the microphone.
        val microphone: Boolean,
        val muted: Boolean,
        val phase: Phase = Phase.CONNECTING,
        // The huddle's notice: its state and the root of its chat. Null until announced.
        val notice: Message? = null,
        // Who is connected, by user ID (LiveKit identities), this phone first.
        val participants: List<String> = emptyList(),
        val speaker: Boolean = false,
        val connectedAt: Long? = null,
        val error: String? = null,
    ) {
        // The huddle's start, else when this phone connected, in epoch milliseconds.
        val since get() = notice?.huddleState?.startedAt?.let(::parseInstant)?.toEpochMilli() ?: connectedAt
    }

    var call by mutableStateOf<Call?>(null)
        private set
    // Why the last huddle ended without the user leaving it, until shown.
    var ended by mutableStateOf<String?>(null)

    private val scope = MainScope()

    // One attempt to be in a huddle. A newer attempt, or leaving, makes it stale: whatever it
    // still finishes afterwards changes nothing.
    private inner class Attempt(val api: Api, val me: String, val conversationId: String) {
        var job: Job? = null
        var room: Room? = null
        // Whether the server must hear that this phone left.
        var connected = false
        val current get() = attempt === this
        val routes: (List<AudioDevice>, AudioDevice?) -> Unit = { _, selected ->
            scope.launch { update(this@Attempt) { copy(speaker = selected is AudioDevice.Speakerphone) } }
        }
    }

    private var attempt: Attempt? = null

    fun microphoneAllowed() =
        app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    // Start or join a conversation's huddle. Call from the user's tap: the foreground service
    // starts at once. Joining another huddle leaves the current one.
    fun join(api: Api, me: String, room: Conversation?, conversationId: String, people: Map<String, Person> = emptyMap()) {
        require(validId(conversationId) && validId(me) && (room == null || room.id == conversationId))
        if (call?.conversationId == conversationId) return
        leave()
        ended = null
        val microphone = microphoneAllowed()
        val next = Attempt(api, me, conversationId)
        attempt = next
        call = Call(conversationId, me, room?.let { callHeading(it, people, me) } ?: RING_PLACEHOLDER,
            room?.direct ?: true, room?.memberIds.orEmpty().filter { it != me }, microphone, !microphone)
        if (!CallService.start(app)) {
            finish("Android didn’t allow the huddle to start. Open Omnichat and try again.")
            return
        }
        next.job = scope.launch { connect(next, resolve = room == null, microphone) }
    }

    // An answered ring. The caller checked the session against the push first.
    fun answer(session: Session, conversationId: String) {
        val origin = Origin.parse(session.server) ?: return
        join(Api(origin, session), session.userId, null, conversationId)
    }

    private suspend fun connect(a: Attempt, resolve: Boolean, microphone: Boolean) = coroutineScope {
        try {
            if (resolve) {
                // An answered ring knows only the conversation ID: check membership and name it.
                val rooms = async { a.api.conversations() }
                val people = async { a.api.people() }
                val conversation = rooms.await().find { it.id == a.conversationId && it.joined } ?: throw HttpFailure(404)
                val names = people.await()
                update(a) {
                    copy(heading = callHeading(conversation, names, a.me), direct = conversation.direct,
                        others = conversation.memberIds.filter { it != a.me })
                }
            }
            val grant = a.api.call(a.conversationId)
            if (!a.current) return@coroutineScope
            val lk = LiveKit.create(app)
            a.room = lk
            lk.audioSwitchHandler?.apply {
                loggingEnabled = false
                preferredDeviceList = phoneRoutes
                registerAudioDeviceChangeListener(a.routes)
            }
            launch { lk.events.collect { handle(a, lk, it) } }
            lk.connect(grant.url, grant.token, ConnectOptions(autoSubscribe = false))
            a.connected = true
            lk.remoteParticipants.values.forEach { participant -> participant.trackPublications.values.forEach(::subscribe) }
            // Like a phone call, the microphone is on when joining, if Android allows it.
            val live = microphone && enableMicrophone(lk, true)
            update(a) {
                copy(phase = Phase.CONNECTED, connectedAt = System.currentTimeMillis(), muted = !live,
                    participants = participants(a, lk))
            }
            val notice = try {
                announce(a.api, a.conversationId)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                update(a) { copy(error = "Connected, but the huddle couldn’t be announced in chat.") }
                null
            }
            if (notice != null) update(a) { copy(notice = notice) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (a.current) finish(callError(e))
        }
    }

    private suspend fun enableMicrophone(lk: Room, enabled: Boolean): Boolean = try {
        lk.localParticipant.setMicrophoneEnabled(enabled)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    private fun participants(a: Attempt, lk: Room): List<String> {
        val others = lk.remoteParticipants.values.mapNotNull { it.identity?.value }.filter(::validId)
        return (listOf(a.me) + others).distinct()
    }

    // Audio only: no camera, screen share or screen share audio.
    private fun subscribe(publication: TrackPublication) {
        if (publication is RemoteTrackPublication && publication.kind == Track.Kind.AUDIO &&
            publication.source != Track.Source.SCREEN_SHARE_AUDIO && !publication.subscribed
        ) publication.setSubscribed(true)
    }

    private fun handle(a: Attempt, lk: Room, event: RoomEvent) {
        if (!a.current || a.room !== lk) return
        when (event) {
            is RoomEvent.TrackPublished -> subscribe(event.publication)
            is RoomEvent.ParticipantConnected, is RoomEvent.ParticipantDisconnected ->
                update(a) { copy(participants = participants(a, lk)) }
            is RoomEvent.Reconnecting -> update(a) { copy(phase = Phase.RECONNECTING) }
            is RoomEvent.Reconnected -> update(a) { copy(phase = Phase.CONNECTED) }
            is RoomEvent.Disconnected -> finish(
                if (event.reason == DisconnectReason.DUPLICATE_IDENTITY) "You joined this huddle on another device."
                else "You have left the huddle. You can join again when you are ready.",
            )
            else -> Unit
        }
    }

    fun setMuted(muted: Boolean) {
        val a = attempt ?: return
        val lk = a.room ?: return
        if (call?.phase != Phase.CONNECTED && call?.phase != Phase.RECONNECTING) return
        val allowed = microphoneAllowed()
        if (!muted && !allowed) {
            update(a) { copy(microphone = false) }
            return
        }
        scope.launch {
            // Unmuting a huddle joined without the microphone publishes it now.
            if (enableMicrophone(lk, !muted)) update(a) { copy(muted = muted, microphone = allowed) }
        }
    }

    fun setSpeaker(on: Boolean) {
        val handler = attempt?.room?.audioSwitchHandler ?: return
        handler.selectDevice(if (on) handler.availableAudioDevices.firstOrNull { it is AudioDevice.Speakerphone } else null)
    }

    // A fresher copy of this huddle's notice, from a poll.
    fun update(notice: Message) {
        val a = attempt ?: return
        val current = call ?: return
        if (notice.conversationId != current.conversationId || !notice.huddle) return
        val known = current.notice?.id
        if (known != null && notice.id != known) return
        if (known == null && notice.huddleState?.live != true) return
        update(a) { copy(notice = notice) }
    }

    fun clearError() {
        attempt?.let { update(it) { copy(error = null) } }
    }

    // Leave the huddle. The returned job tells the server, best effort.
    fun leave(): Job? = finish(null)

    private fun finish(reason: String?): Job? {
        val a = attempt ?: return null
        attempt = null
        call = null
        ended = reason
        a.job?.cancel()
        val lk = a.room
        a.room = null
        lk?.audioSwitchHandler?.unregisterAudioDeviceChangeListener(a.routes)
        runCatching { lk?.release() }
        CallService.stop()
        if (!a.connected) return null
        // Right away, so the huddle closes without waiting for the server's next check of the room.
        return scope.launch {
            withTimeoutOrNull(5_000) {
                try {
                    a.api.left(a.conversationId)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // LiveKit, not this hint, decides who is still connected.
                }
            }
        }
    }

    private fun update(a: Attempt, change: Call.() -> Call) {
        if (!a.current) return
        call = call?.change() ?: return
        CallService.refresh()
    }
}
