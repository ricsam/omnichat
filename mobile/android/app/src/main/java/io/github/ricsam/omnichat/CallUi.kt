package io.github.ricsam.omnichat

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.delay
import livekit.org.webrtc.RendererCommon

const val MICROPHONE_OFF = "Microphone access is off, so you joined muted. Allow it in Android settings: Apps › Omnichat › Permissions."

// What a huddle asks Android for: the microphone, and from Android 13 notifications, which show
// the ongoing huddle with Hang up and Mute while the app is in the background. The notification
// permission's name is a plain string, safe to compile in for older versions that never ask.
// The camera is asked for only when the user turns it on.
@SuppressLint("InlinedApi")
fun huddlePermissions(sdk: Int = Build.VERSION.SDK_INT): List<String> = buildList {
    add(Manifest.permission.RECORD_AUDIO)
    if (sdk >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
}

// Join or start a huddle from a tap: first ask for what Android hasn't granted yet, then join,
// muted if the microphone was refused. Without notifications the huddle still runs.
@Composable
fun rememberHuddleJoin(model: WorkspaceModel): (Conversation) -> Unit {
    val context = LocalContext.current
    var pending by remember { mutableStateOf<Conversation?>(null) }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val target = pending ?: return@rememberLauncherForActivityResult
        pending = null
        model.startHuddle(target)
        if (granted[Manifest.permission.RECORD_AUDIO] == false) model.notice = MICROPHONE_OFF
    }
    return { target ->
        val missing = huddlePermissions().filter { context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) {
            model.startHuddle(target)
        } else {
            pending = target
            request.launch(missing.toTypedArray())
        }
    }
}

// The cameras the device has, by the way they face. An external camera counts as a camera
// without a side.
class Cameras(val any: Boolean, val facings: Set<Facing>) {
    val flips get() = Facing.FRONT in facings && Facing.BACK in facings
}

fun cameras(context: Context): Cameras = try {
    val manager = context.getSystemService(CameraManager::class.java)
    val ids = manager.cameraIdList
    val facings = ids.mapNotNull { id ->
        when (manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING)) {
            CameraCharacteristics.LENS_FACING_FRONT -> Facing.FRONT
            CameraCharacteristics.LENS_FACING_BACK -> Facing.BACK
            else -> null
        }
    }.toSet()
    Cameras(ids.isNotEmpty() && context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY), facings)
} catch (_: Exception) {
    Cameras(false, emptySet())
}

@Composable
private fun rememberNow(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

private fun progress(call: CallController.Call, now: Long) = when (call.phase) {
    CallController.Phase.CONNECTING -> "Connecting…"
    CallController.Phase.RECONNECTING -> "Reconnecting…"
    CallController.Phase.CONNECTED -> call.since?.let { elapsed(it, now) } ?: "In the huddle"
}

// While in a huddle, on every screen: tap to open the call screen. It says when the camera is on,
// since others still see you while you read the chat.
@Composable
fun CallBar(model: WorkspaceModel, call: CallController.Call) {
    val colors = MaterialTheme.colorScheme
    val now = rememberNow()
    Row(Modifier.fillMaxWidth().background(colors.primaryContainer).clickable { model.callOpen = true }
        .padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(Icons.Default.Call, null, tint = colors.onPrimaryContainer)
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Text(call.heading, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold,
                color = colors.onPrimaryContainer)
            Caption(progress(call, now) + (if (call.muted) " · Muted" else "") + if (call.camera.on) " · Camera on" else "")
        }
        if (call.microphone && call.phase != CallController.Phase.CONNECTING) {
            TextButton({ model.calls.setMuted(!call.muted) }) { Text(if (call.muted) "Unmute" else "Mute") }
        }
        TextButton(model::leaveHuddle) { Text("Leave", color = colors.error) }
    }
}

@Composable
fun CallScreen(model: WorkspaceModel, call: CallController.Call, me: Person) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val now = rememberNow()
    val name = { id: String -> if (id == me.id) "You" else personName(model.people, id) }
    val status = if (call.direct) callStatus(call.notice?.huddleState, call.others, name, java.time.Instant.ofEpochMilli(now)) else null
    val cameras = remember { cameras(context) }
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) model.calls.setMuted(false) else model.notice = MICROPHONE_OFF
    }
    // The first time the camera is turned on: Android asks, and without access the huddle goes on.
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) model.calls.setCamera(true) else model.calls.cameraRefused()
    }
    Row(Modifier.fillMaxWidth().padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton({ model.callOpen = false }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
        Text("Huddle", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
    }
    Column(Modifier.fillMaxSize().padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(call.heading, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, maxLines = 2,
                overflow = TextOverflow.Ellipsis)
            Text(progress(call, now) + if (call.participants.size > 1) " · ${call.participants.size} people" else "",
                color = colors.onSurfaceVariant)
            status?.let { Text(it, color = colors.primary) }
        }
        call.error?.let { error ->
            Row(Modifier.fillMaxWidth().background(colors.errorContainer, control).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(error, Modifier.weight(1f).padding(vertical = 8.dp), color = colors.error)
                IconButton(model.calls::clearError) { Icon(Icons.Default.Close, "Dismiss") }
            }
        }
        if (!call.microphone) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Caption("Others can’t hear you: Omnichat may not use the microphone.", Modifier.weight(1f), lines = 3)
                OutlinedButton({ microphone.launch(Manifest.permission.RECORD_AUDIO) }, shape = control) { Text("Allow microphone") }
            }
        }
        CallStage(model, call, me, Modifier.weight(1f).fillMaxWidth())
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val ready = call.phase != CallController.Phase.CONNECTING
            if (call.microphone) {
                FilledTonalButton({ model.calls.setMuted(!call.muted) }, enabled = ready, shape = control) {
                    Text(if (call.muted) "Unmute" else "Mute")
                }
            }
            if (cameras.any) {
                FilledTonalButton({
                    when (cameraTap(call.camera.on, cameras.any, model.calls.cameraAllowed())) {
                        CameraTap.TURN_OFF -> model.calls.setCamera(false)
                        CameraTap.TURN_ON -> model.calls.setCamera(true)
                        CameraTap.ASK -> camera.launch(Manifest.permission.CAMERA)
                        CameraTap.UNAVAILABLE -> model.calls.cameraRefused(CAMERA_MISSING)
                    }
                }, enabled = ready, shape = control) {
                    Text(if (call.camera.on) "Turn off camera" else "Turn on camera")
                }
                if (call.camera.on && cameras.flips) {
                    FilledTonalButton(model.calls::flipCamera, enabled = ready, shape = control) { Text("Switch camera") }
                }
            }
            FilledTonalButton({ model.calls.setSpeaker(!call.speaker) }, enabled = ready, shape = control) {
                Text(if (call.speaker) "Speaker off" else "Speaker")
            }
            if (call.notice != null) {
                OutlinedButton(model::openHuddleChat, enabled = !model.busy, shape = control) { Text("Chat") }
            }
            Button(model::leaveHuddle, shape = control,
                colors = ButtonDefaults.buttonColors(containerColor = colors.error, contentColor = colors.onError)) { Text("Leave") }
        }
        model.origin?.let { origin ->
            // Sharing this phone's screen stays in the web app.
            TextButton({ browse(context, model, huddleUrl(origin, call.conversationId, call.direct)) }) {
                Text("Open in browser to share your screen")
            }
        }
    }
}

private val tileShape = RoundedCornerShape(12.dp)

// Everyone in the huddle as tiles: a grid, or a shared screen in focus with a strip below it.
@Composable
private fun CallStage(model: WorkspaceModel, call: CallController.Call, me: Person, modifier: Modifier) {
    BoxWithConstraints(modifier) {
        val gap = 8.dp
        when (val stage = stage(call.me, call.participants, call.feeds, wide = maxWidth > maxHeight)) {
            is Stage.Focus -> Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(gap)) {
                CallTile(model, call, me, stage.focus, Modifier.weight(1f).fillMaxWidth())
                LazyRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
                    items(stage.strip, key = { it.id }) { tile ->
                        CallTile(model, call, me, tile, Modifier.size(width = 104.dp, height = 132.dp))
                    }
                }
            }
            is Stage.Grid -> if (stage.scrolls) {
                // Tiles scrolled out of view leave the composition, and their video pauses.
                val height = (maxHeight - gap * 2) / 3
                LazyVerticalGrid(GridCells.Fixed(stage.columns), Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(gap),
                    horizontalArrangement = Arrangement.spacedBy(gap)) {
                    items(stage.tiles, key = { it.id }) { tile ->
                        CallTile(model, call, me, tile, Modifier.fillMaxWidth().height(height))
                    }
                }
            } else {
                Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(gap)) {
                    stage.tiles.chunked(stage.columns).forEach { row ->
                        // A last row with fewer tiles spreads them over its width.
                        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(gap)) {
                            row.forEach { tile ->
                                key(tile.id) { CallTile(model, call, me, tile, Modifier.weight(1f).fillMaxHeight()) }
                            }
                        }
                    }
                }
            }
        }
    }
}

// Someone's camera, or their initials while it is off, or a shared screen; named in a corner.
@Composable
private fun CallTile(model: WorkspaceModel, call: CallController.Call, me: Person, tile: Tile, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    val mine = tile.participant == me.id
    val name = if (mine) "You" else personName(model.people, tile.participant)
    val speaking = !tile.screen && tile.participant in call.speaking
    val silent = !tile.screen && if (mine) call.muted else tile.participant in call.silent
    val feed = tile.feed
    val track = feed?.let(model.calls::video)
    BoxWithConstraints(modifier.clip(tileShape).background(if (track != null) Color.Black else colors.surfaceVariant)
        .then(if (speaking) Modifier.border(3.dp, colors.primary, tileShape) else Modifier)) {
        val avatar = (minOf(maxWidth, maxHeight) * 0.42f).coerceIn(36.dp, 96.dp)
        if (feed != null && track != null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                VideoSurface(model, feed, track, mirror = feed.local && call.camera.facing == Facing.FRONT, fit = tile.screen)
            }
        } else {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Avatar(personName(model.people, tile.participant), avatar)
            }
        }
        Row(Modifier.align(Alignment.BottomStart).padding(6.dp).background(Color.Black.copy(alpha = 0.55f), control)
            .padding(horizontal = 7.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            if (silent) Icon(painterResource(R.drawable.mic_off), "Muted", Modifier.size(14.dp), tint = Color.White)
            Text(if (tile.screen) "$name’s screen" else name, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.labelMedium)
        }
    }
}

// A LiveKit video in a TextureView, which composes with the tiles around it. A camera fills its
// tile (cropped); a shared screen fits in it whole. Leaving the composition releases the renderer,
// and adaptive stream then stops the video.
@Composable
private fun VideoSurface(model: WorkspaceModel, feed: Feed, track: VideoTrack, mirror: Boolean, fit: Boolean) {
    key(feed.key) {
        AndroidView(
            factory = { context -> model.calls.renderer(context, track) },
            modifier = if (fit) Modifier.wrapContentSize() else Modifier.fillMaxSize(),
            update = { view ->
                view.setMirror(mirror)
                view.setScalingType(if (fit) RendererCommon.ScalingType.SCALE_ASPECT_FIT else RendererCommon.ScalingType.SCALE_ASPECT_FILL)
            },
            onRelease = { view ->
                runCatching { track.removeRenderer(view) }
                view.release()
            },
        )
    }
}
