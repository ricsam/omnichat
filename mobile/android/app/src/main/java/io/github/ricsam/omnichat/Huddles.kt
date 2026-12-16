package io.github.ricsam.omnichat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Call
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.OffsetDateTime

// Wording and rules mirror the web client (frontend/huddle-state.ts and HuddleNotice.tsx).

/** "Jamie Chen", "Jamie Chen and you", "Jamie, Sam and 2 others". */
fun nameList(ids: List<String>, name: (String) -> String, self: String): String {
    val names = ids.filter { it != self }.map(name).toMutableList()
    if (self in ids) names += "you"
    val text = when {
        names.size <= 2 -> names.joinToString(" and ")
        names.size == 3 -> "${names[0]}, ${names[1]} and ${names[2]}"
        else -> "${names[0]}, ${names[1]} and ${names.size - 2} others"
    }
    return text.replaceFirstChar { it.uppercase() }
}

private fun instant(text: String): Instant? =
    runCatching { Instant.parse(text) }.getOrNull() ?: runCatching { OffsetDateTime.parse(text).toInstant() }.getOrNull()

/** How long an ended huddle lasted, or null when unknown or still live. */
fun huddleLength(state: HuddleState): String? {
    val ended = state.endedAt?.takeIf { it.isNotEmpty() } ?: return null
    val start = instant(state.startedAt) ?: return null
    val end = instant(ended) ?: return null
    val ms = runCatching { Math.subtractExact(end.toEpochMilli(), start.toEpochMilli()) }.getOrNull() ?: return null
    // Older huddles have endedAt == startedAt: their length is unknown.
    if (ms <= 0) return null
    val minutes = Math.round(ms / 60_000.0)
    if (minutes < 1) return "less than a minute"
    if (minutes < 60) return "$minutes min"
    val hours = minutes / 60
    return if (minutes % 60 != 0L) "$hours h ${minutes % 60} min" else "$hours h"
}

// The texts of a huddle notice: live while anyone is in it, then a record of who joined and for how long.
class HuddleNotice(val title: String, val meta: String, val declined: String?, val people: List<String>, val live: Boolean)

fun huddleNotice(state: HuddleState, name: (String) -> String, me: String): HuddleNotice {
    val live = state.live
    val ids = if (live) state.activeIds else state.participantIds
    val meta = listOfNotNull(
        huddleLength(state)?.let { "Lasted $it" },
        when {
            ids.isEmpty() -> null
            live -> "${nameList(ids, name, me)} ${if (ids.size == 1 && ids[0] != me) "is" else "are"} in the huddle"
            else -> nameList(ids, name, me)
        },
    ).filter { it.isNotEmpty() }.joinToString(" · ")
    val declined = state.declinedIds.takeIf { it.isNotEmpty() }?.let { "${nameList(it, name, me)} declined" }
    return HuddleNotice(if (live) "Huddle in progress" else "Huddle ended", meta, declined, ids, live)
}

// The notice's thread is the huddle chat: offered while live, or once anything was said in it.
fun huddleChat(message: Message): String? {
    val count = message.replyCount
    if (message.huddleState?.live != true && count <= 0) return null
    return if (count > 0) "$count ${if (count == 1) "message" else "messages"}" else "Chat"
}

// A live huddle's call actions on its notice, when the server has calls: Join with native audio
// and video, or Leave while this phone is in it, and Open in browser to share a screen.
class CallActions(val join: Boolean, val leave: Boolean, val browser: Boolean)

// Archived channels offer no way into a huddle, only out of one this phone is in.
fun callActions(state: HuddleState, callsEnabled: Boolean, here: Boolean, archived: Boolean = false) =
    if (!callsEnabled || !state.live) CallActions(join = false, leave = false, browser = false)
    else CallActions(join = !here && !archived, leave = here, browser = !archived)

// Built from the selected origin and a checked conversation ID, never from a server-supplied URL.
fun huddleUrl(origin: Origin, conversationId: String, direct: Boolean): String {
    require(validId(conversationId))
    return origin.url.newBuilder().addPathSegment(if (direct) "dm" else "channels")
        .addPathSegment(conversationId).addPathSegment("huddle").build().toString()
}

fun huddleUrl(origin: Origin, room: Conversation) = huddleUrl(origin, room.id, room.direct)

fun personName(people: Map<String, Person>, id: String) = people[id]?.name ?: "Former member"

@Composable
fun HuddleCard(
    message: Message,
    state: HuddleState,
    people: Map<String, Person>,
    me: String,
    enabled: Boolean,
    onJoin: (() -> Unit)?,
    onLeave: (() -> Unit)?,
    onBrowser: (() -> Unit)?,
    onChat: (() -> Unit)?,
) {
    val colors = MaterialTheme.colorScheme
    val notice = huddleNotice(state, { personName(people, it) }, me)
    val chat = if (onChat != null) huddleChat(message) else null
    val shape = RoundedCornerShape(14.dp)
    Column(Modifier.widthIn(max = 580.dp).fillMaxWidth()
        .border(1.dp, if (notice.live) colors.primary.copy(alpha = 0.4f) else colors.outlineVariant, shape)
        .background(if (notice.live) colors.primaryContainer.copy(alpha = 0.45f) else colors.surface, shape)
        .padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(38.dp).background(if (notice.live) colors.primary else colors.surfaceVariant, control),
                contentAlignment = Alignment.Center) {
                Icon(Icons.Default.Call, null, tint = if (notice.live) colors.onPrimary else colors.onSurfaceVariant)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(notice.title, fontWeight = FontWeight.SemiBold, color = if (notice.live) colors.primary else colors.onSurface)
                if (notice.meta.isNotEmpty()) Caption(notice.meta, lines = 3)
                notice.declined?.let { Caption(it, lines = 3) }
            }
        }
        if (notice.people.isNotEmpty()) {
            Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
                notice.people.take(4).forEach { Avatar(personName(people, it), 28.dp) }
                if (notice.people.size > 4) {
                    Text("+${notice.people.size - 4}", Modifier.padding(start = 3.dp),
                        style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
                }
            }
        }
        if (onJoin != null || onLeave != null || onBrowser != null || chat != null) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (onJoin != null) {
                    Button(onJoin, enabled = enabled, shape = control) { Text("Join") }
                }
                if (onLeave != null) {
                    Button(onLeave, enabled = enabled, shape = control,
                        colors = ButtonDefaults.buttonColors(containerColor = colors.error, contentColor = colors.onError)) {
                        Text("Leave")
                    }
                }
                if (chat != null && onChat != null) {
                    OutlinedButton(onChat, enabled = enabled, shape = control) { Text(chat) }
                }
                if (onBrowser != null) {
                    TextButton(onBrowser, enabled = enabled, shape = control) { Text("Open in browser") }
                }
            }
        }
    }
}
