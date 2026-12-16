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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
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
    val workspaces = model.workspaces
    // The server has workspaces, none of them mine: removed from the last one, or not added yet.
    val homeless = workspaces != null && workspaces.current == null
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (peopleOnly) Back(model) else {
            Spacer(Modifier.width(8.dp))
            Mark(40.dp)
        }
        if (peopleOnly) {
            Column(Modifier.weight(1f).padding(horizontal = 10.dp)) {
                Text("New message", style = MaterialTheme.typography.titleLarge, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Bold)
                Caption(workspaces?.current?.name ?: model.origin?.value.orEmpty())
            }
        } else WorkspaceTitle(model, Modifier.weight(1f))
        if (!peopleOnly) {
            if (model.rooms != null && canCreateChannel(workspaces, me)) {
                IconButton({ creating = true }, enabled = !model.busy) { Icon(Icons.Default.Add, "New public channel") }
            }
            if (!homeless) {
                IconButton(model::showPeople, enabled = !model.busy) { Icon(Icons.Default.Edit, "New direct message") }
            }
            IconButton(model::showAccount, enabled = !model.busy) { Icon(Icons.Default.Settings, "Account and notifications") }
        }
    }
    if (homeless && !peopleOnly) {
        NoWorkspace(model, workspaces?.joinable.orEmpty())
        return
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
    val entries = remember(rooms, people, workspaces, filter) {
        inbox(rooms, workspaces).filter { it.title(people, me.id).contains(filter, true) }
            .sortedWith(compareByDescending<Conversation> { it.unreadCount > 0 }.thenBy { it.title(people, me.id).lowercase() })
    }
    val users = remember(people, me, workspaces, filter) { teammates(people.values, me.id, workspaces, filter) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 10.dp)) {
        if (peopleOnly) {
            if (users.isEmpty()) item { Empty("No people found") }
            items(users, key = { it.id }) { person ->
                Row(Modifier.fillMaxWidth().clickable(!model.busy) { model.direct(person) }.padding(16.dp, 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Avatar(person.name)
                    Column(Modifier.weight(1f)) {
                        Text(personLabel(person, me.id),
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
        // Servers with workspaces take channel names as Slack does: lowercase, with hyphens.
        val slack = workspaces != null
        AlertDialog(onDismissRequest = { creating = false }, title = { Text("New public channel") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Anyone in the workspace can join.")
                    OutlinedTextField(name, {
                        if (slack) name = channelNameInput(it) else if (it.length <= 100) name = it
                    }, singleLine = true, label = { Text("Channel name") }, shape = control)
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

// The inbox's title: the workspace shown, or the server's name on servers before workspaces. With
// another workspace to show or one to join, it opens the workspace switcher.
@Composable
private fun WorkspaceTitle(model: WorkspaceModel, modifier: Modifier) {
    val workspaces = model.workspaces
    val switcher = workspaces?.switcher == true
    var open by remember { mutableStateOf(false) }
    Box(modifier.padding(horizontal = 4.dp)) {
        Row(Modifier.clip(control)
            .then(if (switcher) Modifier.clickable(enabled = !model.busy, role = Role.Button) { open = true } else Modifier)
            .padding(horizontal = 6.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f, fill = false)) {
                Text(workspaces?.current?.name ?: model.config?.name.orEmpty(),
                    style = MaterialTheme.typography.titleLarge, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Bold)
                Caption(model.origin?.value.orEmpty())
            }
            if (switcher) Icon(Icons.Default.ArrowDropDown, "Switch workspace")
        }
        if (workspaces != null) {
            DropdownMenu(open && switcher, onDismissRequest = { open = false }) {
                WorkspaceItems(model, workspaces) { open = false }
            }
        }
    }
}

// My workspaces, the one shown checked and the others with what waits there, then those I may join.
@Composable
private fun WorkspaceItems(model: WorkspaceModel, workspaces: WorkspaceState, close: () -> Unit) {
    val rooms = model.rooms.orEmpty()
    workspaces.mine.forEach { workspace ->
        val shown = workspace.id == workspaces.current?.id
        val badge = if (shown) null else workspaceBadge(rooms, workspace.id)
        DropdownMenuItem(
            text = {
                Text(workspace.name, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    fontWeight = if (shown) FontWeight.SemiBold else FontWeight.Normal)
            },
            onClick = { close(); model.showWorkspace(workspace) },
            modifier = Modifier.semantics { selected = shown },
            leadingIcon = { if (shown) Icon(Icons.Default.Check, null) else Spacer(Modifier.size(24.dp)) },
            trailingIcon = badge?.let { { Unread(it) } },
        )
    }
    if (workspaces.mine.isNotEmpty() && workspaces.joinable.isNotEmpty()) HorizontalDivider()
    workspaces.joinable.forEach { workspace ->
        DropdownMenuItem(
            text = { Text("Join ${workspace.name}", maxLines = 1, overflow = TextOverflow.Ellipsis) },
            onClick = { close(); model.joinWorkspace(workspace) },
            enabled = !model.busy,
            leadingIcon = { Icon(Icons.Default.Add, null) },
        )
    }
}

// Mentions waiting in a workspace, else a dot for unread messages there.
@Composable
private fun Unread(badge: WorkspaceBadge) {
    val colors = MaterialTheme.colorScheme
    if (badge.mentions > 0) {
        Text(if (badge.mentions > 99) "99+" else badge.mentions.toString(),
            Modifier.background(colors.primary, CircleShape).padding(horizontal = 7.dp, vertical = 2.dp)
                .semantics { contentDescription = mentions(badge.mentions) },
            color = colors.onPrimary, style = MaterialTheme.typography.labelMedium)
    } else if (badge.unread) {
        Box(Modifier.size(9.dp).background(colors.primary, CircleShape).semantics { contentDescription = "Unread messages" })
    }
}

// Removed from the last workspace, or not added to one yet: the workspaces I may join. The account
// screen (gear) still offers sign-out.
@Composable
private fun NoWorkspace(model: WorkspaceModel, joinable: List<Workspace>) {
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 10.dp)) {
        item {
            Text(NO_WORKSPACE, Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
        }
        items(joinable, key = { it.id }) { workspace ->
            Row(Modifier.fillMaxWidth().padding(16.dp, 9.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Avatar(workspace.name, shape = control)
                Column(Modifier.weight(1f)) {
                    Text(workspace.name, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
                    Caption(workspace.description.ifBlank { members(workspace.memberCount) })
                }
                Button({ model.joinWorkspace(workspace) }, Modifier.semantics { contentDescription = "Join ${workspace.name}" },
                    enabled = !model.busy, shape = control) { Text("Join") }
            }
        }
    }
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
                model.config?.push?.relay != null -> "Your server sends push through a relay that this app doesn’t use."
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
