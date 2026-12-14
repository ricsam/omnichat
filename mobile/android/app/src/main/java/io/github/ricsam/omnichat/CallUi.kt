package io.github.ricsam.omnichat

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

const val MICROPHONE_OFF = "Microphone access is off, so you joined muted. Allow it in Android settings: Apps › Omnichat › Permissions."

// What a huddle asks Android for: the microphone, and from Android 13 notifications, which show
// the ongoing huddle with Hang up and Mute while the app is in the background. The notification
// permission's name is a plain string, safe to compile in for older versions that never ask.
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

// While in a huddle, on every screen: tap to open the call screen.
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
            Caption(progress(call, now) + if (call.muted) " · Muted" else "")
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
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) model.calls.setMuted(false) else model.notice = MICROPHONE_OFF
    }
    Row(Modifier.fillMaxWidth().padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton({ model.callOpen = false }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
        Text("Huddle", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text(call.heading, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        Text(progress(call, now) + if (call.participants.size > 1) " · ${call.participants.size} people" else "",
            color = colors.onSurfaceVariant)
        status?.let { Text(it, color = colors.primary) }
        call.error?.let { error ->
            Row(Modifier.fillMaxWidth().background(colors.errorContainer, control).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(error, Modifier.weight(1f).padding(vertical = 8.dp), color = colors.error)
                IconButton(model.calls::clearError) { Icon(Icons.Default.Close, "Dismiss") }
            }
        }
        if (!call.microphone) {
            Caption("Others can’t hear you: Omnichat may not use the microphone.", lines = 3)
            OutlinedButton({ microphone.launch(Manifest.permission.RECORD_AUDIO) }, shape = control) { Text("Allow microphone") }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val ready = call.phase != CallController.Phase.CONNECTING
            if (call.microphone) {
                FilledTonalButton({ model.calls.setMuted(!call.muted) }, enabled = ready, shape = control) {
                    Text(if (call.muted) "Unmute" else "Mute")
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
            TextButton({ browse(context, model, huddleUrl(origin, call.conversationId, call.direct)) }) {
                Text("Open in browser for video")
            }
        }
        HorizontalDivider()
        Text("In the huddle", style = MaterialTheme.typography.titleMedium)
        if (call.participants.isEmpty()) Caption("Nobody yet")
        call.participants.forEach { id ->
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Avatar(personName(model.people, id), 36.dp)
                Text(name(id), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
