package io.github.ricsam.omnichat

import android.Manifest
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.lifecycle.compose.LifecycleResumeEffect

@Composable
fun Back(model: WorkspaceModel) {
    IconButton(model::back, enabled = !model.busy) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
}

@Composable
fun Directory(model: WorkspaceModel, me: Person, peopleOnly: Boolean) {
    var query by remember(peopleOnly) { mutableStateOf("") }
    var join by remember { mutableStateOf<Conversation?>(null) }
    var creating by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (peopleOnly) Back(model) else {
            Spacer(Modifier.width(8.dp))
            Mark(40.dp)
        }
        Column(Modifier.weight(1f).padding(horizontal = 10.dp)) {
            Text(if (peopleOnly) "New message" else model.workspace?.name.orEmpty(),
                style = MaterialTheme.typography.titleLarge, maxLines = 1,
                overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Bold)
            Caption(model.origin?.value.orEmpty())
        }
        if (!peopleOnly) {
            IconButton({ creating = true }, enabled = !model.busy) { Icon(Icons.Default.Add, "New public channel") }
            IconButton(model::showPeople, enabled = !model.busy) { Icon(Icons.Default.Edit, "New direct message") }
            IconButton(model::showAccount, enabled = !model.busy) { Icon(Icons.Default.Settings, "Account and notifications") }
        }
    }
    OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        placeholder = { Text(if (peopleOnly) "Find people" else "Filter conversations") },
        leadingIcon = { Icon(Icons.Default.Search, null) }, singleLine = true, shape = control)

    val rooms = model.rooms
    val people = model.people
    if (rooms == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            if (model.offline) Text("Waiting for a connection…") else CircularProgressIndicator()
        }
        return
    }
    val filter = query.trim()
    val entries = remember(rooms, people, filter) {
        rooms.filter { it.title(people, me.id).contains(filter, true) }
            .sortedWith(compareByDescending<Conversation> { it.unreadCount > 0 }.thenBy { it.title(people, me.id).lowercase() })
    }
    val users = remember(people, me, filter) {
        people.values.filter {
            val label = if (it.id == me.id) "${it.name} (you)" else it.name
            label.contains(filter, true) || it.email.contains(filter, true)
        }.sortedWith(compareBy<Person> { it.id != me.id }.thenBy { it.name.lowercase() })
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 10.dp)) {
        if (peopleOnly) {
            if (users.isEmpty()) item { Empty("No people found") }
            items(users, key = { it.id }) { person ->
                Row(Modifier.fillMaxWidth().clickable(!model.busy) { model.direct(person) }.padding(16.dp, 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Avatar(person.name)
                    Column(Modifier.weight(1f)) {
                        Text(if (person.id == me.id) "${person.name} (you)" else person.name,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
                        Caption(person.email)
                    }
                }
            }
        } else {
            if (entries.isEmpty()) item { Empty(if (filter.isEmpty()) "Start a direct message to get going." else "No matches") }
            val sections = listOf(
                "Channels" to entries.filter { it.joined && !it.direct },
                "Direct messages" to entries.filter { it.direct },
                "Discover channels" to entries.filterNot { it.joined || it.direct },
            )
            sections.forEach { (heading, conversations) ->
                if (conversations.isNotEmpty()) item { Section(heading) }
                items(conversations, key = { it.id }) { conversation ->
                    ConversationRow(conversation, conversation.title(people, me.id), conversation.avatarName(people, me.id), !model.busy) {
                        if (conversation.joined) model.select(conversation) else join = conversation
                    }
                }
            }
        }
    }
    if (creating) {
        var name by remember { mutableStateOf("") }
        AlertDialog(onDismissRequest = { creating = false }, title = { Text("New public channel") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Anyone in the workspace can join.")
                    OutlinedTextField(name, { if (it.length <= 100) name = it }, singleLine = true,
                        label = { Text("Channel name") }, shape = control)
                }
            },
            confirmButton = {
                TextButton({ creating = false; model.createChannel(name) }, enabled = name.isNotBlank()) { Text("Create") }
            }, dismissButton = { TextButton({ creating = false }) { Text("Cancel") } })
    }
    join?.let { conversation ->
        AlertDialog(onDismissRequest = { join = null }, title = { Text("Join #${conversation.name}?") },
            text = { Text(conversation.description.ifBlank { "Join this public channel to read and send messages." }) },
            confirmButton = { TextButton({ join = null; model.select(conversation) }) { Text("Join channel") } },
            dismissButton = { TextButton({ join = null }) { Text("Cancel") } })
    }
}

@Composable
private fun Section(text: String) {
    Text(text, Modifier.padding(start = 16.dp, top = 14.dp, bottom = 6.dp),
        color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelLarge)
}

@Composable
private fun Empty(text: String) {
    Text(text, Modifier.padding(24.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun ConversationRow(entry: Conversation, title: String, avatarName: String, enabled: Boolean, click: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().clickable(enabled, onClick = click).padding(16.dp, 9.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        if (entry.direct) Avatar(avatarName) else {
            Box(Modifier.size(40.dp).background(colors.surfaceVariant, control), contentAlignment = Alignment.Center) {
                if (entry.restricted) Icon(Icons.Default.Lock, "Private channel", tint = colors.onSurfaceVariant,
                    modifier = Modifier.size(19.dp))
                else Text("#", color = colors.onSurfaceVariant, fontSize = 22.sp)
            }
        }
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = if (entry.unreadCount > 0) FontWeight.Bold else FontWeight.Medium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            val detail = listOfNotNull(
                if (entry.muted) "Muted" else null,
                if (entry.mentionCount > 0) "@ ${entry.mentionCount}" else null,
                entry.description.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            if (detail.isNotEmpty()) Caption(detail)
        }
        if (!entry.joined) Text("Join", color = colors.primary, fontWeight = FontWeight.SemiBold)
        else if (entry.unreadCount > 0) {
            val bg = if (entry.muted) colors.surfaceVariant else colors.primary
            Text(if (entry.unreadCount > 99) "99+" else entry.unreadCount.toString(),
                Modifier.background(bg, CircleShape).padding(9.dp, 4.dp),
                style = MaterialTheme.typography.labelMedium, color = if (entry.muted) colors.onSurfaceVariant else colors.onPrimary)
        }
    }
}

@Composable
fun Account(model: WorkspaceModel, user: Person) {
    val context = LocalContext.current
    var consent by remember { mutableStateOf(false) }
    val microphoneAllowed = { context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED }
    var microphoneOn by remember { mutableStateOf(microphoneAllowed()) }
    // A device that rings for huddles answers with the microphone on: ask for it with push.
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        microphoneOn = allowed
        if (!allowed) model.notice = "Answered huddles start muted until you allow the microphone in Android settings."
    }
    val enable = {
        model.enablePush(user)
        if (model.ringsOffered && !microphoneAllowed()) microphone.launch(Manifest.permission.RECORD_AUDIO)
    }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) enable() else model.notice = "Notification permission wasn’t granted."
    }
    // Android 14 lets people turn off full-screen calls for an app; check again on return.
    var fullScreen by remember { mutableStateOf(true) }
    LifecycleResumeEffect(Unit) {
        fullScreen = Build.VERSION.SDK_INT < 34 ||
            context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
        microphoneOn = microphoneAllowed()
        onPauseOrDispose { }
    }
    Row(Modifier.padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Back(model)
        Text("Account", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
    }
    Column(Modifier.verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Avatar(user.name, 50.dp)
            Column {
                Text(user.name, fontWeight = FontWeight.Bold)
                Caption(user.email, lines = 2)
            }
        }
        Text(model.origin?.value.orEmpty(), color = MaterialTheme.colorScheme.onSurfaceVariant)
        HorizontalDivider()
        Text("Notifications", style = MaterialTheme.typography.titleMedium)
        model.preferences?.let { prefs ->
            OutlinedButton(model::toggleDnd, enabled = !model.busy, shape = control) {
                Text(if (prefs.paused) "Resume notifications" else "Do not disturb for 1 hour")
            }
        }
        val available = Push.available && model.pushMode != PushMode.NONE
        if (available || model.pushEnabled) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Push on this device", Modifier.weight(1f))
                Switch(model.pushEnabled, enabled = !model.busy, onCheckedChange = {
                    if (it) consent = true else model.disablePush()
                })
            }
            if (model.pushEnabled && model.ringsEnabled) {
                Caption("Huddles in direct messages ring this phone for up to 30 seconds.", lines = 3)
                if (!microphoneOn) {
                    OutlinedButton({ microphone.launch(Manifest.permission.RECORD_AUDIO) }, shape = control) {
                        Text("Allow the microphone for answered huddles")
                    }
                }
                if (Build.VERSION.SDK_INT >= 34 && !fullScreen) {
                    Caption("Incoming huddles can’t show full screen, only as a ringing notification.", lines = 3)
                    OutlinedButton({
                        try {
                            context.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                                "package:${context.packageName}".toUri()))
                        } catch (_: ActivityNotFoundException) {
                            model.notice = "Allow full-screen notifications for Omnichat in Android settings."
                        }
                    }, shape = control) { Text("Allow full-screen huddles") }
                }
            }
        } else {
            Caption(when {
                !Push.available -> "This app was built without Google push services."
                model.workspace?.push?.relay != null -> "Your server sends push through a relay that this app doesn’t use."
                else -> "Your server hasn’t enabled Android push."
            }, lines = 4)
        }
        HorizontalDivider()
        Text("Session", style = MaterialTheme.typography.titleMedium)
        Caption("Changing servers signs you out and clears local drafts.", lines = 4)
        OutlinedButton({ model.signOut(true) }, enabled = !model.busy, shape = control) { Text("Sign out and change server") }
        TextButton({ model.signOut(false) }, enabled = !model.busy) { Text("Sign out", color = MaterialTheme.colorScheme.error) }
    }
    if (consent) {
        val server = model.origin?.value
        // Who carries the notifications and who can read them, as the server reaches this app.
        val delivery = when (model.pushMode) {
            PushMode.RELAY -> "Notifications from $server for ${user.email} go through the Omnichat push relay, and " +
                "Google Firebase Cloud Messaging delivers them. Their content is encrypted for this phone: the relay " +
                "and Google can’t read it."
            PushMode.DIRECT -> "Google Firebase Cloud Messaging will deliver notifications from $server for " +
                "${user.email}, encrypted for this phone: Google can’t read their content. This shares a device " +
                "token with $server."
            else -> "Google Firebase Cloud Messaging will deliver generic alerts. This shares a device token with " +
                "$server for ${user.email}."
        }
        AlertDialog(onDismissRequest = { consent = false }, title = { Text("Enable push notifications?") },
            text = { Text("$delivery You can turn it off here at any time." +
                if (model.ringsOffered) " Huddles in direct messages will ring this phone; answering joins with the microphone on." else "") },
            confirmButton = {
                TextButton({
                    consent = false
                    if (Build.VERSION.SDK_INT >= 33) request.launch(Manifest.permission.POST_NOTIFICATIONS)
                    else enable()
                }) { Text("Enable push") }
            }, dismissButton = { TextButton({ consent = false }) { Text("Not now") } })
    }
}
