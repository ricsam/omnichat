package io.github.ricsam.omnichat

import io.livekit.android.room.track.Track
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

// The camera as CameraControl sees it: records what it was asked to do.
private class FakeCamera : CameraDevice {
    val calls = mutableListOf<String>()
    var starts = true
    var switches = true
    // While set, starting waits for it, like a camera that takes a moment to open.
    var opening: CompletableDeferred<Unit>? = null

    override suspend fun capture(on: Boolean, facing: Facing): Boolean {
        calls += if (on) "start $facing" else "pause"
        if (on) opening?.await()
        return !on || starts
    }

    override suspend fun switch(facing: Facing): Boolean {
        calls += "switch $facing"
        return switches
    }
}

class VideoTest {
    private val me = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val ann = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val bob = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val cy = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val dee = "0b6c3f55-2f0c-4b37-9b7f-3c8f5e8d2a11"
    private val eve = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
    private val fay = "a3c1f9d2-6b7e-4f0a-9c3d-2e1b5a7f8c90"

    private fun control(camera: FakeCamera, initial: CameraState = CameraState(), problems: MutableList<String?>? = null) =
        CameraControl(camera, initial) { _, problem -> problems?.add(problem) }

    @Test fun theCameraIsOffWhenJoiningAndAnsweringARing() {
        // CallController.join, also for an answered ring, starts every call with this state.
        val call = CallController.Call(cy, me, RING_PLACEHOLDER, true, listOf(ann), microphone = true, muted = false)
        assertFalse(call.camera.on)
        assertFalse(call.camera.live)
        assertEquals(Facing.FRONT, call.camera.facing)
        assertTrue(call.feeds.isEmpty())
    }

    @Test fun theCameraButtonAsksForAccessFirstAndNeedsACamera() {
        assertEquals(CameraTap.ASK, cameraTap(on = false, hasCamera = true, permitted = false))
        assertEquals(CameraTap.TURN_ON, cameraTap(on = false, hasCamera = true, permitted = true))
        assertEquals(CameraTap.UNAVAILABLE, cameraTap(on = false, hasCamera = false, permitted = true))
        // Turning off never needs access, even if it was taken away in Settings meanwhile.
        assertEquals(CameraTap.TURN_OFF, cameraTap(on = true, hasCamera = true, permitted = false))
        assertTrue(CAMERA_OFF.contains("Apps › Omnichat › Permissions"))
        // Once the camera is turned on again, why it didn't start before goes away; other problems stay.
        for (problem in listOf(CAMERA_OFF, CAMERA_FAILED, CAMERA_SWITCH_FAILED, CAMERA_MISSING)) {
            assertNull(withoutCameraProblem(problem))
        }
        val announce = "Connected, but the huddle couldn’t be announced in chat."
        assertEquals(announce, withoutCameraProblem(announce))
        assertNull(withoutCameraProblem(null))
    }

    @Test fun theCameraPausesInTheBackgroundAndComesBackIfItWasOn() = runBlocking {
        val camera = FakeCamera()
        val states = mutableListOf<CameraState>()
        val control = CameraControl(camera) { state, _ -> states += state }
        control.turn(true)
        assertEquals(listOf("start FRONT"), camera.calls)
        assertTrue(control.capturing)
        control.visible(false)
        assertEquals("pause", camera.calls.last())
        assertTrue("Still on: it comes back", control.state.on)
        assertFalse(control.state.live)
        assertFalse(control.capturing)
        control.visible(true)
        assertEquals(listOf("start FRONT", "pause", "start FRONT"), camera.calls)
        assertTrue(control.state.live)
        control.turn(false)
        assertEquals("pause", camera.calls.last())
        // Off stays off across the background.
        control.visible(false)
        control.visible(true)
        assertEquals(4, camera.calls.size)
        // Every change reaches the call screen, the background ones too.
        assertEquals(listOf(true, false, true, false, false, false), states.map { it.live })
        assertEquals(listOf(true, true, true, false, false, false), states.map { it.on })
        assertEquals(listOf(false, true, false, false, true, false), states.map { it.background })
    }

    @Test fun turningOnInTheBackgroundWaitsForTheForeground() = runBlocking {
        val camera = FakeCamera()
        val control = control(camera, CameraState(background = true))
        control.turn(true)
        assertTrue(camera.calls.isEmpty())
        assertTrue(control.state.on)
        control.visible(true)
        assertEquals(listOf("start FRONT"), camera.calls)
    }

    @Test fun aCameraThatDoesntStartTurnsOffWithAReason() = runBlocking {
        val camera = FakeCamera().apply { starts = false }
        val problems = mutableListOf<String?>()
        val control = control(camera, problems = problems)
        control.turn(true)
        assertFalse(control.state.on)
        assertFalse(control.capturing)
        assertEquals(CAMERA_FAILED, problems.last())
        // Coming back from the background doesn't try again by itself.
        control.visible(false)
        control.visible(true)
        assertEquals(listOf("start FRONT"), camera.calls)
        camera.starts = true
        control.turn(true)
        assertTrue(control.capturing)
    }

    @Test fun switchingCamerasTakesEffectWhileTheCameraRuns() = runBlocking {
        val camera = FakeCamera()
        val problems = mutableListOf<String?>()
        val control = control(camera, problems = problems)
        // Chosen before the camera starts: it opens that camera.
        control.flip()
        assertTrue(camera.calls.isEmpty())
        control.turn(true)
        assertEquals(listOf("start BACK"), camera.calls)
        control.flip()
        assertEquals("switch FRONT", camera.calls.last())
        assertEquals(Facing.FRONT, control.state.facing)
        // Paused, the camera resumes the one it used, then switches.
        control.visible(false)
        control.flip()
        assertEquals("pause", camera.calls.last())
        control.visible(true)
        assertEquals(listOf("start BACK", "switch FRONT", "pause", "start BACK", "switch BACK"), camera.calls)
        camera.switches = false
        control.flip()
        assertEquals("switch FRONT", camera.calls.last())
        assertEquals("The camera it still uses", Facing.BACK, control.state.facing)
        assertEquals(CAMERA_SWITCH_FAILED, problems.last())
    }

    @Test fun changesWaitForASlowCameraAndTheLastOneWins() = runBlocking {
        val camera = FakeCamera()
        val opening = CompletableDeferred<Unit>()
        camera.opening = opening
        val control = control(camera)
        val on = launch { control.turn(true) }
        yield()
        assertEquals(listOf("start FRONT"), camera.calls)
        // The app leaves the foreground while the camera is still opening.
        val hidden = launch { control.visible(false) }
        yield()
        assertEquals(1, camera.calls.size)
        opening.complete(Unit)
        on.join()
        hidden.join()
        assertEquals(listOf("start FRONT", "pause"), camera.calls)
        assertFalse(control.capturing)
        assertTrue(control.state.on)
    }

    @Test fun aRecreatedScreenDoesntHideTheApp() {
        val seen = mutableListOf<Boolean>()
        val screens = Screens { seen += it }
        screens.started()
        // Rotation: the activity stops and starts again.
        screens.stopped(recreating = true)
        screens.started()
        // Another screen of the app opens over it, then the app goes to the background.
        screens.started()
        screens.stopped(recreating = false)
        assertEquals(listOf(true, true), seen)
        screens.stopped(recreating = false)
        assertEquals(listOf(true, true, false), seen)
        screens.stopped(recreating = false)
        assertEquals("No count below zero", 3, seen.size)
        screens.started()
        assertEquals(true, seen.last())
    }

    @Test fun receivesAllSoundAndTheVideoOfCamerasAndScreens() {
        for (source in Track.Source.values()) assertTrue(source.name, receives(Track.Kind.AUDIO, source))
        assertTrue(receives(Track.Kind.VIDEO, Track.Source.CAMERA))
        assertTrue(receives(Track.Kind.VIDEO, Track.Source.SCREEN_SHARE))
        assertFalse(receives(Track.Kind.VIDEO, Track.Source.UNKNOWN))
        assertFalse(receives(Track.Kind.VIDEO, Track.Source.MICROPHONE))
        assertFalse(receives(Track.Kind.UNRECOGNIZED, Track.Source.CAMERA))
        assertEquals(VideoSource.CAMERA, videoSource(Track.Source.CAMERA))
        assertEquals(VideoSource.SCREEN, videoSource(Track.Source.SCREEN_SHARE))
        assertNull(videoSource(Track.Source.SCREEN_SHARE_AUDIO))
    }

    @Test fun feedsAreTheVideosThatShowInTheOrderTheyAppeared() {
        val cam = Published(ann, VideoSource.CAMERA, "a1", shows = true)
        val screen = Published(bob, VideoSource.SCREEN, "b1", shows = true)
        val mine = Published(me, VideoSource.CAMERA, "local", shows = true, local = true)
        val first = feeds(emptyList(), listOf(cam, mine))
        assertEquals(listOf("a1", "local"), first.map { it.key })
        assertTrue(first.last().local)
        // A new video comes last; ones that stopped showing drop out.
        val second = feeds(first, listOf(screen, cam, Published(me, VideoSource.CAMERA, "local", shows = false, local = true)))
        assertEquals(listOf("a1", "b1"), second.map { it.key })
        assertEquals(VideoSource.SCREEN, second.last().source)
        // Muted, unsubscribed, of another kind of source, or from an identity that isn't a user.
        assertTrue(feeds(emptyList(), listOf(
            Published(ann, VideoSource.CAMERA, "a2", shows = false),
            Published(ann, null, "a3", shows = true),
            Published("agent-1", VideoSource.CAMERA, "x", shows = true),
        )).isEmpty())
        // The same track reported twice shows once.
        assertEquals(1, feeds(emptyList(), listOf(cam, cam)).size)
    }

    private fun camera(id: String) = Feed(id, VideoSource.CAMERA, "cam-$id", local = id == me)
    private fun screen(id: String, key: String = "screen-$id") = Feed(id, VideoSource.SCREEN, key)

    @Test fun aGridShowsEveryoneWithTheirCameraOrInitials() {
        val alone = stage(me, listOf(me), emptyList()) as Stage.Grid
        assertEquals(listOf(Tile(me)), alone.tiles)
        assertEquals(1, alone.columns)
        // Others first, this phone last; no camera means initials (no feed).
        val pair = stage(me, listOf(me, ann), listOf(camera(ann))) as Stage.Grid
        assertEquals(listOf(Tile(ann, camera(ann)), Tile(me)), pair.tiles)
        assertEquals(1, pair.columns)
        assertEquals(2, pair.rows)
        assertFalse(pair.scrolls)
        // With my camera on, my tile is the self-view.
        val selfView = stage(me, listOf(me, ann), listOf(camera(me))) as Stage.Grid
        assertEquals(Tile(me, camera(me)), selfView.tiles.last())
        assertTrue(selfView.tiles.last().feed!!.local)
        val four = stage(me, listOf(me, ann, bob, cy), emptyList()) as Stage.Grid
        assertEquals(2, four.columns)
        assertEquals(2, four.rows)
        val six = stage(me, listOf(me, ann, bob, cy, dee, eve), emptyList()) as Stage.Grid
        assertEquals(3, six.rows)
        assertFalse(six.scrolls)
        // Beyond three rows the grid scrolls, and tiles out of view pause.
        val seven = stage(me, listOf(me, ann, bob, cy, dee, eve, fay), emptyList()) as Stage.Grid
        assertEquals(4, seven.rows)
        assertTrue(seven.scrolls)
        // A wide screen uses more columns and two rows.
        assertEquals(2, (stage(me, listOf(me, ann), emptyList(), wide = true) as Stage.Grid).columns)
        val wide = stage(me, listOf(me, ann, bob, cy, dee), emptyList(), wide = true) as Stage.Grid
        assertEquals(3, wide.columns)
        assertFalse(wide.scrolls)
        assertTrue((stage(me, listOf(me, ann, bob, cy, dee, eve, fay), emptyList(), wide = true) as Stage.Grid).scrolls)
        // Someone whose video arrived before the participant list: still shown.
        assertEquals(listOf(ann, me), (stage(me, listOf(me), listOf(camera(ann))) as Stage.Grid).tiles.map { it.participant })
    }

    @Test fun aSharedScreenTakesTheFocusWithEveryoneInTheStrip() {
        val focus = stage(me, listOf(me, ann, bob), listOf(camera(ann), screen(bob))) as Stage.Focus
        assertEquals(Tile(bob, screen(bob)), focus.focus)
        assertTrue(focus.focus.screen)
        assertEquals(listOf(Tile(ann, camera(ann)), Tile(bob), Tile(me)), focus.strip)
        // The newest screen is in focus; the other screen joins the strip.
        val two = stage(me, listOf(me, ann, bob), listOf(screen(ann), screen(bob))) as Stage.Focus
        assertEquals(bob, two.focus.participant)
        assertEquals(listOf("person:$ann", "person:$bob", "person:$me", "screen:screen-$ann"), two.strip.map { it.id })
        // A person's tile and their screen's tile are different tiles.
        assertNotEquals(Tile(bob).id, Tile(bob, screen(bob)).id)
        assertEquals(Tile(ann).id, Tile(ann, camera(ann)).id)
    }
}
