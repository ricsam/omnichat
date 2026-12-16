package io.github.ricsam.omnichat

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit

// Workspaces (servers after 0.5.0): one account belongs to several, with a role in each, as in
// Slack. The app shows one workspace at a time; its rules mirror shared/permissions.ts and
// shared/channels.ts. Servers before workspaces answer 404 to GET /api/workspaces: the app then
// works as before, with every conversation in one list.

const val OWNER = "owner"
const val ADMIN = "admin"
const val GUEST = "guest"
const val POSTING_MANAGERS = "managers"
const val CHANNEL_NAME_MAX = 80

const val NO_WORKSPACE = "You're not in a workspace yet"
const val ARCHIVED_NOTE = "This channel is archived. Its history is read-only."

fun managersOnlyNote(room: Conversation) =
    "Only channel managers, owners and admins can post in #${room.name}. You can still reply in threads."

fun members(count: Int) = if (count == 1) "1 member" else "$count members"

fun mentions(count: Int) = if (count == 1) "1 mention" else "$count mentions"

// The workspaces of a server that has them, and the one shown: one of mine, null only without any.
data class WorkspaceState(val mine: List<Workspace>, val joinable: List<Workspace>, val current: Workspace?) {
    // Show another of my workspaces; anything else changes nothing.
    fun showing(id: String) = mine.find { it.id == id }?.let { copy(current = it) } ?: this

    // The switcher offers something only with another workspace, or one to join.
    val switcher get() = mine.size > 1 || joinable.isNotEmpty()

    // My role in one of my workspaces.
    fun role(workspaceId: String?) = mine.find { it.id == workspaceId }?.role

    companion object {
        // The preferred workspace while it is listed, else the first.
        fun of(list: WorkspaceList, preferred: String?) =
            WorkspaceState(list.workspaces, list.joinable, list.workspaces.find { it.id == preferred } ?: list.workspaces.firstOrNull())
    }
}

// Where the app remembers each account's workspace: plain local preferences. A workspace ID isn't
// a secret, and it never goes into a URL or a notification.
interface WorkspaceMemory {
    fun recall(account: String): String?
    fun remember(account: String, workspaceId: String)
}

class PreferenceMemory(context: Context) : WorkspaceMemory {
    // Excluded from backup and device transfer like everything else (extraction_rules.xml).
    private val preferences = context.getSharedPreferences("workspaces", Context.MODE_PRIVATE)
    override fun recall(account: String) = preferences.getString(account, null)?.takeIf(::validId)
    override fun remember(account: String, workspaceId: String) = preferences.edit { putString(account, workspaceId) }
}

// The preference key of a signed-in account, its server origin and user ID, which the file then
// doesn't name.
fun workspaceAccount(origin: String, userId: String) = sha256Hex("$origin $userId")

// Which workspace the app shows one signed-in account.
class WorkspaceSelection(private val memory: WorkspaceMemory, origin: String, userId: String) {
    private val account = workspaceAccount(origin, userId)

    // Null until the first list, and for servers before workspaces.
    var state by mutableStateOf<WorkspaceState?>(null)
        private set

    // A list from the server, or null when it predates workspaces. The workspace shown stays
    // while it is listed; at first the remembered one shows, and otherwise the first.
    fun update(list: WorkspaceList?) {
        state = list?.let { WorkspaceState.of(it, state?.current?.id ?: memory.recall(account)) }
        state?.current?.let { remember(it.id) }
    }

    // Show one of my workspaces. Before the first list, the choice waits for it.
    fun show(id: String) {
        val known = state ?: return remember(id)
        state = known.showing(id)
        state?.current?.let { remember(it.id) }
    }

    // A conversation opens in its own workspace, such as one a notification names in another.
    fun open(room: Conversation) {
        room.workspaceId?.takeIf(::validId)?.let(::show)
    }

    private fun remember(id: String) {
        if (memory.recall(account) != id) memory.remember(account, id)
    }
}

// The inbox: the joined channels and DMs of the workspace shown, and its public channels to
// discover. Archived channels stay out of it, but still open from a notification. Servers before
// workspaces list every conversation.
fun inbox(rooms: List<Conversation>, workspaces: WorkspaceState?): List<Conversation> {
    if (workspaces == null) return rooms.filterNot { it.archived }
    val shown = workspaces.current?.id ?: return emptyList()
    return rooms.filter { it.workspaceId == shown && !it.archived }
}

// What the switcher shows for a workspace: the mentions waiting in its joined, unarchived
// conversations, or whether an unmuted one has unread messages.
data class WorkspaceBadge(val mentions: Int, val unread: Boolean)

fun workspaceBadge(rooms: List<Conversation>, workspaceId: String): WorkspaceBadge {
    val active = rooms.filter { it.workspaceId == workspaceId && it.joined && !it.archived }
    return WorkspaceBadge(active.sumOf { it.mentionCount }, active.any { !it.muted && it.unreadCount > 0 })
}

// How the people picker names someone: yourself as "<Name> (you)", for a note to self.
fun personLabel(person: Person, me: String) = if (person.id == me) "${person.name} (you)" else person.name

// People to start a direct message with, matching `filter` by name or email: yourself first, then
// everyone else by name. On servers with workspaces, only members of the workspace shown; guests'
// directories already list only the people they may see.
fun teammates(people: Collection<Person>, me: String, workspaces: WorkspaceState?, filter: String = ""): List<Person> {
    val shown = workspaces?.current?.id
    return people.filter { person ->
        (workspaces == null || (shown != null && shown in person.workspaces)) &&
            (personLabel(person, me).contains(filter, true) || person.email.contains(filter, true))
    }.sortedWith(compareBy<Person> { it.id != me }.thenBy { it.name.lowercase() })
}

// canCreateChannel: owners, admins and server administrators; members unless the workspace keeps
// channel creation to admins; never guests. Servers before workspaces let everyone.
fun canCreateChannel(workspaces: WorkspaceState?, me: Person): Boolean {
    if (workspaces == null) return true
    val workspace = workspaces.current ?: return false
    if (me.serverAdmin || workspace.role == OWNER || workspace.role == ADMIN) return true
    return workspace.role != null && workspace.role != GUEST && workspace.channelCreation == "members"
}

// channelAbilities().post: a top-level message, or a thread reply also sent to the conversation.
// Not in archived channels; with posting limited to managers, channel managers, workspace owners
// and admins and server administrators. Thread-only replies stay open to every member.
fun canPost(room: Conversation, role: String?, me: Person): Boolean {
    if (room.archived) return false
    if (room.direct || room.posting != POSTING_MANAGERS) return true
    return me.id in room.managerIds || role == OWNER || role == ADMIN || me.serverAdmin
}

// What replaces the conversation's composer, or null when I can post there.
fun composerNote(room: Conversation, role: String?, me: Person) = when {
    room.archived -> ARCHIVED_NOTE
    !canPost(room, role, me) -> managersOnlyNote(room)
    else -> null
}

private val space = Regex("[\\s\\p{Z}\\uFEFF]")
private val outsideName = Regex("[^\\p{Ll}\\p{Lo}\\p{Lm}\\p{M}\\p{Nd}_-]")

// shared/channels.ts channelNameInput: what someone types, as a channel name while they type it.
// Lowercase, a hyphen for each space, other characters dropped, at most 80 characters.
fun channelNameInput(text: String): String {
    val name = text.lowercase().replace(space, "-").replace(outsideName, "")
    if (name.codePointCount(0, name.length) <= CHANNEL_NAME_MAX) return name
    return name.substring(0, name.offsetByCodePoints(0, CHANNEL_NAME_MAX))
}

// For in-app actions the server explains a 400, 403 or 409 itself, such as "This channel is
// archived" or a channel name in use.
fun serverReason(error: Throwable): String? =
    (error as? HttpFailure)?.takeIf { it.status == 400 || it.status == 403 || it.status == 409 }?.error?.takeIf { it.isNotBlank() }
