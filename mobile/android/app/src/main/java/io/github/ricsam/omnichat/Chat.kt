package io.github.ricsam.omnichat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val timeFormat = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)

// Video and screen sharing stay in the web app. The address is built locally from the selected origin.
internal fun browse(context: Context, model: WorkspaceModel, url: String) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        model.notice = "Install a browser to open huddles there."
    } catch (_: SecurityException) {
        model.notice = "Opening the browser isn’t permitted on this device."
    }
}

@Composable
fun Chat(model: WorkspaceModel, room: Conversation, me: Person) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val title = room.title(model.people, me.id)
    val messages = model.history.messages
    val latest = messages.lastOrNull()
    val state = rememberLazyListState()
    val owner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    val atBottom by remember { derivedStateOf { !state.canScrollBackward } }
    val visible by remember { derivedStateOf { state.layoutInfo.visibleItemsInfo.firstOrNull()?.key } }
    val origin = model.origin
    val calls = model.config?.callsEnabled == true
    // This phone's huddle: there is at most one live huddle per conversation.
    val here = model.calls.call?.conversationId == room.id
    val join = rememberHuddleJoin(model)
    // Archived channels are read-only; some channels let only their managers post.
    val readOnly = composerNote(room, model.roleIn(room), me)

    // Stable keys preserve a reader's place when new messages arrive. At the end
    // of the conversation, explicitly follow new items instead of anchoring to the old one.
    var follow by remember { mutableStateOf(true) }
    LaunchedEffect(state) {
        snapshotFlow { state.isScrollInProgress }.collect { scrolling ->
            follow = !scrolling && !state.canScrollBackward
        }
    }
    LaunchedEffect(latest?.id) {
        if (follow && latest != null) state.scrollToItem(0)
    }
    // Show the message a notification named, or the one whose thread was just closed.
    LaunchedEffect(Unit) {
        val index = messages.asReversed().indexOfFirst { it.id == model.anchor }
        if (index > 0) {
            follow = false
            state.scrollToItem(index)
        }
    }
    LaunchedEffect(owner, latest?.id, atBottom, visible) {
        if (latest == null || !atBottom || visible != latest.id) return@LaunchedEffect
        owner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            delay(350)
            while (!model.readIfVisible(room.id, latest.id)) delay(10_000)
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Back(model)
            Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                Text(if (room.direct) title else "# $title", fontSize = 18.sp, fontWeight = FontWeight.Bold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                room.topic?.takeIf { !room.direct && it.isNotBlank() }?.let { Caption(it) }
                Caption(listOfNotNull(if (room.archived) "Archived" else null,
                    if (room.muted) "Muted" else null,
                    if (room.isSelf(me.id)) "Only visible to you"
                    else if (room.direct) "Direct message"
                    else if (room.restricted) "Private channel"
                    else "Public channel",
                    if (room.isSelf(me.id)) null
                    else if (room.memberIds.size == 1) "1 member"
                    else "${room.memberIds.size} members").joinToString(" · "))
            }
            Box {
                IconButton({ menu = true }) { Icon(Icons.Default.MoreVert, "Conversation options") }
                DropdownMenu(menu, onDismissRequest = { menu = false }) {
                    // No huddles start or join in archived channels; leaving still works.
                    if (calls && (here || !room.archived)) {
                        val live = messages.any { it.huddle && it.huddleState?.live == true }
                        DropdownMenuItem(text = { Text(if (here) "Leave huddle" else if (live) "Join huddle" else "Start huddle") },
                            onClick = { menu = false; if (here) model.leaveHuddle() else join(room) })
                    }
                    DropdownMenuItem(text = { Text(if (room.muted) "Unmute conversation" else "Mute conversation") },
                        onClick = { menu = false; model.toggleMute() }, enabled = !model.busy)
                }
            }
        }
        HorizontalDivider()
        Box(Modifier.fillMaxWidth().weight(1f)) {
            if (messages.isEmpty()) {
                Text("No messages yet. Say hello!", Modifier.align(Alignment.Center), color = colors.onSurfaceVariant)
            }
            LazyColumn(Modifier.fillMaxSize(), state = state, reverseLayout = true, contentPadding = PaddingValues(vertical = 8.dp)) {
                itemsIndexed(messages.asReversed(), key = { _, message -> message.id }) { _, message ->
                    if (message.id == model.unreadMarker) {
                        Text("New messages", Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                            color = colors.primary, style = MaterialTheme.typography.labelMedium)
                    }
                    val actions = message.huddleState?.let { callActions(it, calls, here, room.archived) }
                    MessageRow(model, message, me,
                        onThread = { model.openThread(message) },
                        onJoin = if (actions?.join == true) { { join(room) } } else null,
                        onLeave = if (actions?.leave == true) { { model.leaveHuddle() } } else null,
                        onBrowser = if (actions?.browser == true && origin != null) {
                            { browse(context, model, huddleUrl(origin, room)) }
                        } else null,
                        writable = !room.archived,
                        highlighted = message.id == model.highlight)
                }
                if (model.history.hasMore) item {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        TextButton(model::older, enabled = !model.busy) { Text("Load earlier messages") }
                    }
                }
            }
            if (!atBottom) {
                FilledTonalButton({ scope.launch { state.animateScrollToItem(0) } },
                    Modifier.align(Alignment.BottomCenter).padding(10.dp)) {
                    Icon(Icons.Default.KeyboardArrowDown, null)
                    Text("Latest")
                }
            }
        }
        HorizontalDivider()
        if (readOnly != null) {
            ReadOnly(readOnly)
            return@Column
        }
        Row(Modifier.fillMaxWidth().padding(12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(model.draft, model::edit, Modifier.weight(1f), readOnly = model.busy,
                placeholder = { Text("Message $title", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                shape = control, maxLines = 5)
            FilledIconButton({ follow = true; model.send() },
                Modifier.size(48.dp), enabled = !model.busy && model.draft.isNotBlank(), shape = control) {
                Icon(Icons.AutoMirrored.Filled.Send, "Send")
            }
        }
    }
}

// What shows instead of a composer where I can't post: an archived channel, or one where only
// its managers post.
@Composable
fun ReadOnly(text: String) {
    Text(text, Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(16.dp),
        color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
}

// One message in the conversation or in a thread. Replying happens in threads: `onThread`
// (conversation only) opens the message's thread from its reply count, its menu and a huddle
// notice's chat button. Messages of archived channels aren't `writable`: they offer no reactions
// or replies, but their threads still open.
@Composable
fun MessageRow(
    model: WorkspaceModel,
    message: Message,
    user: Person,
    onThread: (() -> Unit)? = null,
    onJoin: (() -> Unit)? = null,
    onLeave: (() -> Unit)? = null,
    onBrowser: (() -> Unit)? = null,
    note: String? = null,
    quote: Boolean = true,
    writable: Boolean = true,
    highlighted: Boolean = false,
) {
    val colors = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    val timestamp = remember(message.createdAt) {
        runCatching { timeFormat.format(Instant.parse(message.createdAt).atZone(ZoneId.systemDefault())) }.getOrDefault("")
    }
    // Servers before 0.3.0 send no huddle state: their notices show as plain text.
    val huddle = message.huddleState?.takeIf { message.huddle }
    Row(Modifier.fillMaxWidth()
        .then(if (highlighted) Modifier.background(colors.primaryContainer.copy(alpha = 0.55f)) else Modifier)
        .padding(start = 16.dp, end = 2.dp, top = 10.dp, bottom = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Avatar(message.author.name, 36.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(message.author.name, maxLines = 1, overflow = TextOverflow.Ellipsis,
                fontWeight = FontWeight.SemiBold, color = if (message.author.id == user.id) colors.primary else colors.onSurface)
            Caption(timestamp + (if (message.editedAt != null) " · Edited" else "") + (if (message.pinned) " · Pinned" else ""))
            note?.let { Caption(it, lines = 2) }
            if (quote) message.replyTo?.let {
                Column(Modifier.fillMaxWidth().background(colors.surfaceVariant, control).padding(10.dp)) {
                    Text(it.authorName, maxLines = 1, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelMedium)
                    Caption(displayMentions(it.excerpt), lines = 2)
                }
            }
            if (huddle != null) {
                HuddleCard(message, huddle, model.people, user.id, !model.busy, onJoin, onLeave, onBrowser, onThread)
            } else {
                SelectionContainer { Text(remember(message) { message.body() }, fontSize = 15.sp, lineHeight = 22.sp) }
            }
            // A huddle card offers its chat itself.
            if (message.replyCount > 0 && huddle == null && onThread != null) {
                TextButton(onThread, Modifier.heightIn(min = 40.dp), enabled = !model.busy,
                    contentPadding = PaddingValues(horizontal = 0.dp)) {
                    Text(replies(message.replyCount), style = MaterialTheme.typography.labelLarge)
                }
            }
            if (message.reactions.isNotEmpty()) {
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    message.reactions.forEach { group ->
                        val label = "${group.emoji} ${group.userIds.size}"
                        if (writable) {
                            FilterChip(user.id in group.userIds, { model.react(message, group.emoji) },
                                label = { Text(label) }, enabled = !model.busy)
                        } else {
                            Text(label, Modifier.padding(vertical = 4.dp)
                                .background(if (user.id in group.userIds) colors.primaryContainer else colors.surfaceVariant, control)
                                .padding(horizontal = 12.dp, vertical = 6.dp), style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
            }
        }
        // Every action in the menu writes: replies and reactions.
        if (writable) Box {
            IconButton({ menu = true }, enabled = !model.busy) { Icon(Icons.Default.MoreVert, "Message actions", tint = colors.onSurfaceVariant) }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (onThread != null) {
                    DropdownMenuItem(text = { Text("Reply in thread") }, onClick = { menu = false; onThread() })
                }
                Row {
                    listOf("👍", "❤️", "🎉", "😂").forEach { emoji ->
                        IconButton({ menu = false; model.react(message, emoji) }) { Text(emoji, fontSize = 20.sp) }
                    }
                }
            }
        } else Spacer(Modifier.width(14.dp))
    }
}
