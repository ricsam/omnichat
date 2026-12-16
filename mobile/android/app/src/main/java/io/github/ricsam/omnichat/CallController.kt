package io.github.ricsam.omnichat

import android.Manifest
import android.content.pm.PackageManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.twilio.audioswitch.AudioDevice
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.RoomOptions
import io.livekit.android.events.DisconnectReason
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.TrackPublication
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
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

// Video only flows for tiles on screen (adaptive stream), and this phone sends only the video
// layers someone watches (dynacast).
private val roomOptions = RoomOptions(adaptiveStream = true, dynacast = true)

// Which of others' tracks this phone receives: all their sound (microphone and a shared screen's)
// and the video of their cameras and shared screens.
fun receives(kind: Track.Kind, source: Track.Source) = when (kind) {
    Track.Kind.AUDIO -> true
    Track.Kind.VIDEO -> videoSource(source) != null
    else -> false
}

fun videoSource(source: Track.Source) = when (source) {
    Track.Source.CAMERA -> VideoSource.CAMERA
    Track.Source.SCREEN_SHARE -> VideoSource.SCREEN
    else -> null
}

private val Facing.position get() = if (this == Facing.FRONT) CameraPosition.FRONT else CameraPosition.BACK

/**
 * One huddle at a time on this phone, with native audio and video through LiveKit. It belongs to
 * the app, not a screen, so it outlives activities and can start from an answered ring;
 * CallService keeps the app in the foreground while it lasts. The join protocol is the web
 * client's (frontend/Huddle.tsx): POST /call, connect, POST /call/connected, and POST /call/left
 * after leaving. Main thread only.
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
        // This phone's camera: off when joining, also after answering a ring.
        val camera: CameraState = CameraState(),
        // The cameras and shared screens to show, this phone's camera included, as they appeared.
        val feeds: List<Feed> = emptyList(),
        // Others whose microphone is off, and who is speaking now.
        val silent: Set<String> = emptySet(),
        val speaking: Set<String> = emptySet(),
    ) {
        // The huddle's start, else when this phone connected, in epoch milliseconds.
        val since get() = notice?.huddleState?.startedAt?.let(::parseInstant)?.toEpochMilli() ?: connectedAt
    }

    var call by mutableStateOf<Call?>(null)
        private set
    // Why the last huddle ended without the user leaving it, until shown.
    var ended by mutableStateOf<String?>(null)

    private val scope = MainScope()
    // Whether one of the app's screens is visible: the camera only runs while one is.
    private var visible = false

    // One attempt to be in a huddle. A newer attempt, or leaving, makes it stale: whatever it
    // still finishes afterwards changes nothing.
    private inner class Attempt(val api: Api, val me: String, val conversationId: String) {
        var job: Job? = null
        // Camera changes, cancelled with the attempt before its room is released.
        val work = SupervisorJob()
        var room: Room? = null
        var camera: CameraControl? = null
        // The video tracks the feeds show, by feed key.
        var videos: Map<String, VideoTrack> = emptyMap()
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

    fun cameraAllowed() =
        app.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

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
        // The front camera, as in other video calls, unless the device has only a back one.
        val facings = cameras(app).facings
        val facing = if (Facing.FRONT !in facings && Facing.BACK in facings) Facing.BACK else Facing.FRONT
        call = Call(conversationId, me, room?.let { callHeading(it, people, me) } ?: RING_PLACEHOLDER,
            room?.direct ?: true, room?.memberIds.orEmpty().filter { it != me }, microphone, !microphone,
            camera = CameraState(facing = facing, background = !visible))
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
            val lk = LiveKit.create(app, roomOptions)
            a.room = lk
            a.camera = CameraControl(LiveKitCamera(a, lk), call?.camera ?: CameraState(background = !visible)) { state, problem ->
                // A camera that didn't start because access was withdrawn (an expired one-time grant)
                // says how to allow it again.
                val shown = if (problem == CAMERA_FAILED && !cameraAllowed()) CAMERA_OFF else problem
                update(a) { copy(camera = state, error = shown ?: error) }
            }
            lk.audioSwitchHandler?.apply {
                loggingEnabled = false
                preferredDeviceList = phoneRoutes
                registerAudioDeviceChangeListener(a.routes)
            }
            launch { lk.events.collect { handle(a, lk, it) } }
            lk.connect(grant.url, grant.token, ConnectOptions(autoSubscribe = false))
            a.connected = true
            lk.remoteParticipants.values.forEach { participant -> participant.trackPublications.values.forEach(::subscribe) }
            // Like a phone call, the microphone is on when joining, if Android allows it. The
            // camera stays off until the user turns it on.
            val live = microphone && enableMicrophone(lk, true)
            update(a) {
                copy(phase = Phase.CONNECTED, connectedAt = System.currentTimeMillis(), muted = !live,
                    participants = participants(a, lk))
            }
            media(a, lk)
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

    // The camera of one attempt's room, for its CameraControl.
    private inner class LiveKitCamera(private val a: Attempt, private val lk: Room) : CameraDevice {
        private val usable get() = a.current && a.room === lk

        override suspend fun capture(on: Boolean, facing: Facing): Boolean {
            if (!usable) return false
            val local = lk.localParticipant
            if (on && local.getTrackPublication(Track.Source.CAMERA) == null) {
                lk.videoTrackCaptureDefaults = lk.videoTrackCaptureDefaults.copy(deviceId = null, position = facing.position)
            }
            val done = try {
                if (on && !cameraAllowed()) false else local.setCameraEnabled(on)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            } catch (_: NotImplementedError) {
                // LiveKit's answer when it finds no camera to open.
                false
            }
            if (usable) media(a, lk)
            return done
        }

        override suspend fun switch(facing: Facing): Boolean {
            if (!usable) return false
            val track = lk.localParticipant.getTrackPublication(Track.Source.CAMERA)?.track as? LocalVideoTrack ?: return false
            return try {
                track.switchCamera(position = facing.position)
                true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
        }
    }

    private fun participants(a: Attempt, lk: Room): List<String> {
        val others = lk.remoteParticipants.values.mapNotNull { it.identity?.value }.filter(::validId)
        return (listOf(a.me) + others).distinct()
    }

    // Everyone's sound, and the video of cameras and shared screens. Adaptive stream pauses the
    // video of tiles that aren't on screen.
    private fun subscribe(publication: TrackPublication) {
        if (publication is RemoteTrackPublication && receives(publication.kind, publication.source) && !publication.subscribed) {
            publication.setSubscribed(true)
        }
    }

    // Who shows which video, whose microphone is off, and who is in the room.
    private fun media(a: Attempt, lk: Room) {
        if (!a.current || a.room !== lk) return
        val videos = mutableMapOf<String, VideoTrack>()
        val published = buildList {
            lk.localParticipant.getTrackPublication(Track.Source.CAMERA)?.let { publication ->
                val track = publication.track as? VideoTrack
                val key = "local:${publication.sid}:${System.identityHashCode(track)}"
                if (track != null) videos[key] = track
                add(Published(a.me, VideoSource.CAMERA, key, track != null && !publication.muted, local = true))
            }
            lk.remoteParticipants.values.forEach { participant ->
                val id = participant.identity?.value ?: return@forEach
                participant.trackPublications.values.forEach { publication ->
                    if (publication.kind != Track.Kind.VIDEO) return@forEach
                    val track = publication.track as? VideoTrack
                    val key = "${publication.sid}:${System.identityHashCode(track)}"
                    if (track != null) videos[key] = track
                    add(Published(id, videoSource(publication.source), key,
                        track != null && publication.subscribed && !publication.muted))
                }
            }
        }
        val silent = lk.remoteParticipants.values.filter { participant ->
            participant.getTrackPublication(Track.Source.MICROPHONE)?.muted != false
        }.mapNotNull { it.identity?.value }.toSet()
        a.videos = videos
        update(a) { copy(feeds = feeds(feeds, published), silent = silent, participants = participants(a, lk)) }
    }

    private fun handle(a: Attempt, lk: Room, event: RoomEvent) {
        if (!a.current || a.room !== lk) return
        when (event) {
            is RoomEvent.TrackPublished -> {
                subscribe(event.publication)
                media(a, lk)
            }
            is RoomEvent.ParticipantConnected, is RoomEvent.ParticipantDisconnected,
            is RoomEvent.TrackSubscribed, is RoomEvent.TrackUnsubscribed, is RoomEvent.TrackUnpublished,
            is RoomEvent.TrackMuted, is RoomEvent.TrackUnmuted -> media(a, lk)
            is RoomEvent.ActiveSpeakersChanged ->
                update(a) { copy(speaking = event.speakers.mapNotNull { it.identity?.value }.toSet()) }
            is RoomEvent.Reconnecting -> update(a) { copy(phase = Phase.RECONNECTING) }
            is RoomEvent.Reconnected -> {
                update(a) { copy(phase = Phase.CONNECTED) }
                media(a, lk)
            }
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

    // The camera button, after Android allowed the camera. Turning it on moves the sound from the
    // earpiece to the speaker, as in other video calls.
    fun setCamera(on: Boolean) {
        val a = attempt ?: return
        val control = a.camera ?: return
        if (on) update(a) { copy(error = withoutCameraProblem(error)) }
        scope.launch(a.work) {
            control.turn(on)
            if (on && control.capturing && a.current) {
                val handler = a.room?.audioSwitchHandler ?: return@launch
                if (handler.selectedAudioDevice is AudioDevice.Earpiece) setSpeaker(true)
            }
        }
    }

    fun flipCamera() {
        val a = attempt ?: return
        val control = a.camera ?: return
        scope.launch(a.work) { control.flip() }
    }

    // The camera button found no camera access, and Android didn't grant it.
    fun cameraRefused(problem: String = CAMERA_OFF) {
        attempt?.let { update(it) { copy(error = problem) } }
    }

    // Whether one of the app's screens is visible. The camera pauses while none is, and comes
    // back when one is again, if it was on.
    fun visible(visible: Boolean) {
        if (this.visible == visible) return
        this.visible = visible
        val a = attempt ?: return
        val control = a.camera
        if (control == null) {
            update(a) { copy(camera = camera.copy(background = !visible)) }
            return
        }
        scope.launch(a.work) { control.visible(visible) }
    }

    // The track a feed shows, while the feed's huddle lasts.
    fun video(feed: Feed): VideoTrack? = attempt?.videos?.get(feed.key)

    // A view that draws a feed's track with its room's graphics context. Release it when done.
    fun renderer(context: android.content.Context, track: VideoTrack): TextureViewRenderer {
        val view = TextureViewRenderer(context)
        val lk = attempt?.room ?: return view
        lk.initVideoRenderer(view)
        track.addRenderer(view)
        return view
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
        a.work.cancel()
        val lk = a.room
        a.room = null
        a.camera = null
        a.videos = emptyMap()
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
        val before = call ?: return
        val after = before.change()
        call = after
        // Who speaks changes many times a second: post the notification only when it changes.
        if (notified(before) != notified(after)) CallService.refresh()
    }

    // What the ongoing call notification and its service depend on.
    private fun notified(call: Call) = listOf(call.heading, call.phase, call.muted, call.microphone, call.since)
}
