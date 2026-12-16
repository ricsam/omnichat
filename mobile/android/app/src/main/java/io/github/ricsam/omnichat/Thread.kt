package io.github.ricsam.omnichat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// Wording mirrors the web client's thread drawer (frontend/Thread.tsx).

const val INVALID_CURSOR = "Invalid thread cursor"
const val INVALID_FIELDS = "Invalid request fields"
const val THREAD_ONLY_NOTE = "This server shows every thread reply in the conversation. Send again to post it there."

// Servers before 0.3.0 reject the unknown threadOnly field like any invalid request field.
fun predatesThreadOnly(error: Throwable, sentThreadOnly: Boolean) =
    sentThreadOnly && error is HttpFailure && error.status == 400 && error.error == INVALID_FIELDS

// A reply stays in its thread unless also sent to the conversation. Also-sent replies carry no
// threadOnly field at all, so even servers before 0.3.0 take them on the first try.
fun keepsInThread(supported: Boolean, alsoSend: Boolean) = supported && !alsoSend

// The reply used as the paging cursor is no longer in the thread, for example it was deleted.
fun invalidCursor(error: Throwable) = error is HttpFailure && error.status == 400 && error.error == INVALID_CURSOR

fun replies(count: Int) = "$count ${if (count == 1) "reply" else "replies"}"

// A huddle notice's thread is the huddle chat.
fun threadDivider(log: ThreadLog): String {
    val count = log.count
    return if (log.root.huddle) "$count ${if (count == 1) "message" else "messages"}" else replies(count)
}

fun threadEmpty(root: Message) = if (root.huddle) {
    "No messages yet. Everyone in this conversation can read the huddle chat, also after the huddle ends."
} else "Be the first to reply."

// Shown on a reply that was also posted to the conversation.
fun alsoSentNote(room: Conversation) = if (room.direct) "Also sent as direct message" else "Also sent to #${room.name}"

fun alsoSendLabel(room: Conversation) = if (room.direct) "Also send as direct message" else "Also send to #${room.name}"

// Positions in the thread list: the root with its divider, the replies, "Load more replies",
// then replies sent after the gap.
fun threadIndex(log: ThreadLog, id: String?): Int {
    if (id == null) return -1
    if (log.root.id == id) return 0
    val reply = log.replies.indexOfFirst { it.id == id }
    if (reply >= 0) return 1 + reply
    val sent = log.sent.indexOfFirst { it.id == id }
    return if (sent >= 0) 1 + log.replies.size + (if (log.hasMore) 1 else 0) + sent else -1
}

@Composable
fun ThreadScreen(model: WorkspaceModel, room: Conversation, me: Person) {
    val colors = MaterialTheme.colorScheme
    val open = model.thread ?: return
    val log = open.log
    val title = room.title(model.people, me.id)
    val state = rememberLazyListState()
    val context = LocalContext.current
    val join = rememberHuddleJoin(model)
    val calls = model.config?.callsEnabled == true
    val here = model.calls.call?.conversationId == room.id
    // Where only managers post to the conversation, everyone else's replies stay in the thread.
    val postable = canPost(room, model.roleIn(room), me)
    // Opens at the root, or at the reply it was opened for. Follow new replies only after
    // sending one, or while the reader stays at the end.
    var follow by remember { mutableStateOf(false) }
    LaunchedEffect(state) {
        snapshotFlow { state.isScrollInProgress }.collect { scrolling ->
            if (!scrolling) follow = !state.canScrollForward
        }
    }
    LaunchedEffect(Unit) {
        val index = log?.let { threadIndex(it, open.highlight) } ?: -1
        if (index > 0) state.scrollToItem(index)
    }
    val last = log?.let { (it.sent.lastOrNull() ?: it.replies.lastOrNull())?.id }
    LaunchedEffect(last) {
        if (log != null && last != null && follow) state.animateScrollToItem(threadIndex(log, last))
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Back(model)
            Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                Text("Thread", fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Caption(if (room.direct) title else "# $title")
            }
        }
        HorizontalDivider()
        if (log == null) {
            Box(Modifier.fillMaxWidth().weight(1f).padding(24.dp), contentAlignment = Alignment.Center) {
                Text("This thread was deleted.", color = colors.onSurfaceVariant)
            }
            return@Column
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f), state = state, contentPadding = PaddingValues(vertical = 8.dp)) {
            item(key = log.root.id) {
                Column {
                    val actions = log.root.huddleState?.let { callActions(it, calls, here, room.archived) }
                    val origin = model.origin
                    MessageRow(model, log.root, me,
                        onJoin = if (actions?.join == true) { { join(room) } } else null,
                        onLeave = if (actions?.leave == true) { { model.leaveHuddle() } } else null,
                        onBrowser = if (actions?.browser == true && origin != null) {
                            { browse(context, model, huddleUrl(origin, room)) }
                        } else null,
                        writable = !room.archived,
                        highlighted = log.root.id == open.highlight)
                    Row(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(threadDivider(log), color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelMedium)
                        HorizontalDivider(Modifier.weight(1f))
                    }
                    if (log.count == 0) {
                        Text(threadEmpty(log.root), Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                            color = colors.onSurfaceVariant)
                    }
                }
            }
            items(log.replies, key = { it.id }) { reply -> Reply(model, room, log, reply, me, open.highlight) }
            if (log.hasMore) item(key = "more") {
                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                    TextButton(model::moreReplies, enabled = !model.busy) { Text("Load more replies") }
                }
            }
            items(log.sent, key = { it.id }) { reply -> Reply(model, room, log, reply, me, open.highlight) }
        }
        HorizontalDivider()
        // Archived channels are read-only, their threads too.
        if (room.archived) {
            ReadOnly(ARCHIVED_NOTE)
            return@Column
        }
        model.threadNote?.let { note ->
            Row(Modifier.fillMaxWidth().background(colors.surfaceVariant).padding(start = 16.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(note, Modifier.weight(1f).padding(vertical = 8.dp), style = MaterialTheme.typography.bodyMedium)
                IconButton({ model.threadNote = null }) { Icon(Icons.Default.Close, "Dismiss") }
            }
        }
        Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 12.dp,
            bottom = if (model.threadOnlyReplies) 0.dp else 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(model.threadDraft, model::editThread, Modifier.weight(1f), readOnly = model.busy,
                placeholder = { Text("Reply…", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                shape = control, maxLines = 5)
            FilledIconButton({ follow = true; model.sendReply() },
                Modifier.size(48.dp), enabled = !model.busy && model.threadDraft.isNotBlank(), shape = control) {
                Icon(Icons.AutoMirrored.Filled.Send, "Send reply")
            }
        }
        // Replies stay in the thread unless also sent to the conversation. Servers before 0.3.0
        // show every reply there, so the choice is hidden for them. Only those who may post to the
        // conversation can make that choice.
        if (model.threadOnlyReplies) {
            val also = model.alsoSend && postable
            Row(Modifier.fillMaxWidth()
                .toggleable(also, enabled = !model.busy && postable, role = Role.Checkbox) { model.alsoSend = it }
                .padding(start = 4.dp, end = 12.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Checkbox(also, onCheckedChange = null, enabled = !model.busy && postable)
                Text(alsoSendLabel(room), style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    color = if (postable) Color.Unspecified else colors.onSurface.copy(alpha = 0.38f))
            }
        }
    }
}

@Composable
private fun Reply(model: WorkspaceModel, room: Conversation, log: ThreadLog, reply: Message, me: Person, highlight: String?) {
    MessageRow(model, reply, me,
        note = if (reply.threadOnly) null else alsoSentNote(room),
        // Every reply answers the root: only quotes of other replies say something.
        quote = reply.replyTo?.id != log.root.id,
        writable = !room.archived,
        highlighted = reply.id == highlight)
}
