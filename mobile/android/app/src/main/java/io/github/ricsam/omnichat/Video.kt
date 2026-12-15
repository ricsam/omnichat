package io.github.ricsam.omnichat

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

// Huddle video on this phone: its camera, the videos others show, and how the call screen lays
// them out. Plain Kotlin: CallController connects it to LiveKit, the tests to fakes.

const val CAMERA_OFF = "Camera access is off, so others can’t see you. Allow it in Android settings: Apps › Omnichat › Permissions."
const val CAMERA_FAILED = "Omnichat couldn’t start the camera. Close other apps that use it and try again."
const val CAMERA_SWITCH_FAILED = "Omnichat couldn’t switch cameras."
const val CAMERA_MISSING = "This device has no camera."

// A reason the camera didn't start is old news once the camera is turned on again.
fun withoutCameraProblem(error: String?) =
    error?.takeUnless { it in setOf(CAMERA_OFF, CAMERA_FAILED, CAMERA_SWITCH_FAILED, CAMERA_MISSING) }

enum class Facing { FRONT, BACK }

/**
 * This phone's camera in a huddle. It is off when joining, also after answering a ring, and on
 * only once the person turns it on. Android doesn't let the app use the camera while it isn't
 * visible (the call service has the phoneCall and microphone types, not camera), so the camera
 * pauses then and resumes when the app is visible again, if it was on.
 */
data class CameraState(
    // The person turned the camera on and hasn't turned it off.
    val on: Boolean = false,
    val facing: Facing = Facing.FRONT,
    // The app isn't visible.
    val background: Boolean = false,
) {
    // Whether the camera should be capturing now.
    val live get() = on && !background
}

// What the camera button does: turn it off, ask Android for access first, or turn it on.
enum class CameraTap { TURN_ON, TURN_OFF, ASK, UNAVAILABLE }

fun cameraTap(on: Boolean, hasCamera: Boolean, permitted: Boolean) = when {
    on -> CameraTap.TURN_OFF
    !hasCamera -> CameraTap.UNAVAILABLE
    !permitted -> CameraTap.ASK
    else -> CameraTap.TURN_ON
}

/** The camera as CameraControl drives it: LiveKit's local participant in the app, a fake in tests. */
interface CameraDevice {
    /**
     * Starts the camera, publishing it the first time with the [facing] camera, or pauses it
     * (muted, and released for other apps). False when that failed.
     */
    suspend fun capture(on: Boolean, facing: Facing): Boolean

    /** Switches the running camera to the [facing] one. False when that failed. */
    suspend fun switch(facing: Facing): Boolean
}

/**
 * Brings the camera in line with what the person wants and whether the app is visible, one step
 * at a time: taps, the app leaving the foreground and returning can't overtake each other, and
 * the last change wins. [changed] hears every new state, with a problem to show when a step
 * failed. Use from one thread (the main thread in the app).
 */
class CameraControl(
    private val device: CameraDevice,
    initial: CameraState = CameraState(),
    private val changed: (CameraState, String?) -> Unit = { _, _ -> },
) {
    var state = initial
        private set

    // What the device does, as far as this control knows.
    var capturing = false
        private set
    private var published = false
    private var facing = initial.facing
    private val lock = Mutex()

    suspend fun turn(on: Boolean) = change { copy(on = on) }

    // The app became visible, or stopped being visible.
    suspend fun visible(visible: Boolean) = change { copy(background = !visible) }

    suspend fun flip() = change { copy(facing = if (facing == Facing.FRONT) Facing.BACK else Facing.FRONT) }

    private suspend fun change(update: CameraState.() -> CameraState) {
        val next = state.update()
        if (next != state) {
            state = next
            changed(state, null)
        }
        lock.withLock { apply() }
    }

    private fun fail(problem: String, update: CameraState.() -> CameraState) {
        state = state.update()
        changed(state, problem)
    }

    private suspend fun apply() {
        while (true) {
            val want = state
            if (want.live && capturing && facing != want.facing) {
                if (device.switch(want.facing)) facing = want.facing
                else fail(CAMERA_SWITCH_FAILED) { copy(facing = this@CameraControl.facing) }
                continue
            }
            if (want.live == capturing) return
            if (!want.live) {
                // Pausing can't leave the camera on: count it as paused either way.
                device.capture(false, want.facing)
                capturing = false
                continue
            }
            if (!device.capture(true, want.facing)) {
                fail(CAMERA_FAILED) { copy(on = false) }
                return
            }
            capturing = true
            // The first start opens the wanted camera; a later one resumes the camera it used.
            if (!published) facing = want.facing
            published = true
        }
    }
}

/**
 * Whether one of the app's screens is visible, from their starts and stops. A screen that Android
 * recreates (rotation, dark mode) stops and starts again without the app counting as hidden.
 */
class Screens(private val changed: (Boolean) -> Unit) {
    private var started = 0

    fun started() {
        if (started++ == 0) changed(true)
    }

    fun stopped(recreating: Boolean) {
        if (started == 0) return
        started--
        if (started == 0 && !recreating) changed(false)
    }
}

enum class VideoSource { CAMERA, SCREEN }

/**
 * A video to show: someone's camera or a shared screen. [key] is unique to one LiveKit track,
 * so a track that is replaced gets a new renderer.
 */
data class Feed(val participant: String, val source: VideoSource, val key: String, val local: Boolean = false)

/** What LiveKit reports about one video track: whose, which source and whether it shows anything. */
class Published(val participant: String, val source: VideoSource?, val key: String, val shows: Boolean, val local: Boolean = false)

/**
 * The videos to show, in the order they appeared: cameras and shared screens that are
 * subscribed (or this phone's own) and not muted. A new shared screen comes last, which puts it
 * in focus.
 */
fun feeds(previous: List<Feed>, published: List<Published>): List<Feed> {
    val now = published.filter { it.shows && it.source != null && validId(it.participant) }
        .map { Feed(it.participant, checkNotNull(it.source), it.key, it.local) }
        .distinctBy { it.key }
    val kept = previous.filter { old -> now.any { it == old } }
    return kept + now.filter { it !in kept }
}

/** A tile on the call screen: someone's camera, or their initials while it is off, or a shared screen. */
data class Tile(val participant: String, val feed: Feed? = null) {
    val screen get() = feed?.source == VideoSource.SCREEN
    // Stable while the tile shows the same person or screen, for lazy lists.
    val id get() = if (screen) "screen:${feed?.key}" else "person:$participant"
}

sealed interface Stage {
    /** Everyone in a grid [columns] wide. Beyond [rows] rows it scrolls, and tiles out of view pause their video. */
    data class Grid(val tiles: List<Tile>, val columns: Int, val rows: Int, val scrolls: Boolean) : Stage

    /** The newest shared screen in focus, everyone else in a strip under it. */
    data class Focus(val focus: Tile, val strip: List<Tile>) : Stage
}

// A portrait phone shows up to three rows of tiles, one column for two people. A wide screen
// shows two rows.
fun gridColumns(count: Int, wide: Boolean) = when {
    count <= 1 -> 1
    wide -> if (count <= 4) 2 else 3
    count <= 2 -> 1
    else -> 2
}

/**
 * How the call screen shows a huddle: a tile for each person (others first, in the order they
 * joined, then this phone), with their camera or their initials; a shared screen takes the focus
 * with everyone in a strip, like the web client.
 */
fun stage(me: String, participants: List<String>, feeds: List<Feed>, wide: Boolean = false): Stage {
    val people = (participants + feeds.map { it.participant }).distinct().let { ids ->
        ids.filter { it != me } + ids.filter { it == me }
    }
    val tiles = people.map { id -> Tile(id, feeds.firstOrNull { it.participant == id && it.source == VideoSource.CAMERA }) }
    val screens = feeds.filter { it.source == VideoSource.SCREEN }
    if (screens.isNotEmpty()) {
        val focus = screens.last()
        return Stage.Focus(Tile(focus.participant, focus), tiles + screens.dropLast(1).map { Tile(it.participant, it) })
    }
    val columns = gridColumns(tiles.size, wide)
    val rows = (tiles.size + columns - 1) / columns
    return Stage.Grid(tiles, columns, rows, scrolls = rows > if (wide) 2 else 3)
}
