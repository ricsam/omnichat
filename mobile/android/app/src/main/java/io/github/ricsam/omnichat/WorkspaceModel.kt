package io.github.ricsam.omnichat

import android.app.Application
import android.app.NotificationManager
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.time.Instant
import javax.net.ssl.SSLException

enum class Panel { INBOX, ROOM, THREAD, ACCOUNT, PEOPLE }

// A thread shown on top of its conversation. `log` is null once the thread was deleted or is
// no longer available. `highlight` is a reply to scroll to, such as one a notification named.
class OpenThread(val roomId: String, val rootId: String, val highlight: String?, val log: ThreadLog?) {
    fun with(next: ThreadLog?) = OpenThread(roomId, rootId, highlight, next)
}

// Pages of 100 replies to look through for a reply a notification names before giving up.
private const val SEEK_PAGES = 10
// Live huddle notices outside the polled page to refresh per poll.
private const val NOTICE_REFRESHES = 3

class WorkspaceModel(application: Application) : AndroidViewModel(application) {
    private val app = application as OmnichatApp
    private val store = app.sessions
    private var api: Api? = null
    private val client get() = checkNotNull(api)
    private var revision = 0
    private val drafts = mutableMapOf<String, String>()
    private val browser = BrowserLogin()
    private var browserTimeout: Job? = null

    var waitingForBrowser by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set
    var loading by mutableStateOf(true)
        private set
    var notice by mutableStateOf<String?>(null)
    var offline by mutableStateOf(false)
        private set
    var origin by mutableStateOf<Origin?>(null)
        private set
    // The selected server's public configuration.
    var config by mutableStateOf<ServerConfig?>(null)
        private set
    var me by mutableStateOf<Person?>(null)
        private set
    var people by mutableStateOf<Map<String, Person>>(emptyMap())
        private set
    // Every conversation of every workspace I belong to; the inbox shows those of one workspace.
    var rooms by mutableStateOf<List<Conversation>?>(null)
        private set
    // Which workspace shows, for this sign-in; remembered per account.
    private val memory: WorkspaceMemory = PreferenceMemory(application)
    private var selection by mutableStateOf<WorkspaceSelection?>(null)
    // The server's workspaces and the one shown, or null for servers before workspaces.
    val workspaces get() = selection?.state
    var panel by mutableStateOf(Panel.INBOX)
        private set
    var room by mutableStateOf<Conversation?>(null)
        private set
    var history by mutableStateOf(Page(emptyList(), false))
        private set
    var unreadMarker by mutableStateOf<String?>(null)
        private set
    var draft by mutableStateOf("")
        private set
    // A message to point out in the conversation, such as the one a notification named.
    var highlight by mutableStateOf<String?>(null)
        private set
    // Where the conversation opens: the highlighted message, or the one whose thread was open.
    var anchor by mutableStateOf<String?>(null)
        private set
    var thread by mutableStateOf<OpenThread?>(null)
        private set
    var threadDraft by mutableStateOf("")
        private set
    // Thread replies stay in the thread unless also sent to the conversation.
    var alsoSend by mutableStateOf(false)
    var threadNote by mutableStateOf<String?>(null)
    // False once this signed-in server turned out to predate thread-only replies (before 0.3.0).
    var threadOnlyReplies by mutableStateOf(true)
        private set
    private val threadDrafts = mutableMapOf<String, String>()
    var preferences by mutableStateOf<Preferences?>(null)
        private set
    var pushEnabled by mutableStateOf(false)
        private set
    // Whether this device's push registration asked the server to ring it for huddles.
    var ringsEnabled by mutableStateOf(false)
        private set
    // An encrypted push registration is renewed once after each launch (docs/push-protocol.md).
    private var launchRefresh = true
    // The huddle this phone is in, and whether its call screen shows over everything else.
    val calls get() = app.calls
    var callOpen by mutableStateOf(false)

    init { restore() }

    private fun errorText(error: Exception): String = when (error) {
        // In the app the server says itself why it refuses, such as "This channel is archived".
        is HttpFailure -> serverReason(error)?.takeIf { api?.session != null } ?: when (error.status) {
            in 300..399 -> "Redirect refused. Use your server’s exact HTTPS address."
            401 -> "Check your email and password."
            403 -> "Access denied. Check the server’s public address."
            404 -> "Not found. Check the server address or your access."
            429 -> "Too many requests. Try again in a minute."
            else -> "The server could not complete the request (${error.status})."
        }
        is SSLException -> "Couldn’t verify this server’s secure connection."
        is IOException -> "Can’t reach the server. Check your connection and try again."
        else -> "Couldn’t complete the request. Check the server and try again."
    }

    // Serialize user actions. Any in-flight poll started before an action must not
    // overwrite its results or carry data into another account, screen or room.
    private fun action(block: suspend () -> Unit) {
        if (busy) return
        revision++
        busy = true
        notice = null
        viewModelScope.launch {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is HttpFailure && e.status == 401 && api?.session != null) {
                    expire()
                } else notice = errorText(e)
            } finally {
                busy = false
            }
        }
    }

    private fun install(client: Api, user: Person) {
        cancelBrowser()
        api = client
        pushEnabled = client.session?.pushToken != null
        ringsEnabled = client.session?.pushRings == true
        launchRefresh = true
        threadOnlyReplies = true
        selection = client.session?.let { WorkspaceSelection(memory, it.server, it.userId) }
        me = user
        loading = false
    }

    fun restore() = action {
        val session = try {
            store.load()
        } catch (_: Exception) {
            store.save(null)
            notice = "The previous sign-in couldn’t be restored. Connect again."
            null
        }
        if (session == null) {
            loading = false
            return@action
        }
        val server = requireNotNull(Origin.parse(session.server))
        val saved = Api(server, session)
        api = saved
        origin = server
        val user = saved.me()
        config = Api(server).config()
        install(saved, user)
    }

    fun connect(address: String) = action {
        cancelBrowser()
        val parsed = Origin.parse(address)
        if (parsed == null) {
            notice = "Use https://host or https://host:port, without a path."
            return@action
        }
        val info = Api(parsed).config()
        origin = parsed
        config = info
    }

    private suspend fun signedIn(server: Origin, credentials: Pair<Session, Person>) {
        check(origin === server && me == null && api == null)
        val (session, user) = credentials
        store.save(session)
        install(Api(server, session), user)
    }

    fun login(email: String, password: String) = action {
        cancelBrowser()
        val server = checkNotNull(origin)
        signedIn(server, Api(server).login(email, password))
    }

    fun startBrowser(provider: LoginProvider): String? {
        val server = origin ?: return null
        val settings = config ?: return null
        if (busy || loading || me != null || api != null || !settings.mobileOidc || provider !in settings.providers) return null
        cancelBrowser()
        notice = null
        val url = browser.start(server, provider.id, SystemClock.elapsedRealtime())
        waitingForBrowser = true
        browserTimeout = viewModelScope.launch {
            delay(BrowserLogin.MAX_AGE_MS)
            cancelBrowser()
            notice = "Sign-in expired. Start again to continue."
        }
        return url.toString()
    }

    fun cancelBrowser() {
        browserTimeout?.cancel()
        browserTimeout = null
        browser.cancel()
        waitingForBrowser = false
    }

    fun browserCallback(uri: String) {
        // Never allow an intent to interrupt sign-in, replace a session or select a server.
        if (me != null || (busy && !loading)) return
        val failure = "Couldn’t complete browser sign-in. Please start again."
        val grant = browser.consume(uri, origin, SystemClock.elapsedRealtime())
        cancelBrowser()
        if (grant == null || busy || loading || api != null || config?.mobileOidc != true) {
            notice = failure
            return
        }
        action {
            try {
                // The server also enforces a 120-second, one-time code lifetime. Exchange
                // immediately; no queuing, persistence, browser cookies or redirect following.
                signedIn(grant.origin, Api(grant.origin).exchange(grant))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                notice = failure
            }
        }
    }

    private fun clear(changeServer: Boolean) {
        cancelBrowser()
        revision++
        api = null
        loading = false
        me = null
        panel = Panel.INBOX
        room = null
        rooms = null
        selection = null
        people = emptyMap()
        history = Page(emptyList(), false)
        unreadMarker = null
        drafts.clear()
        draft = ""
        highlight = null
        anchor = null
        thread = null
        threadDrafts.clear()
        threadDraft = ""
        alsoSend = false
        threadNote = null
        threadOnlyReplies = true
        preferences = null
        pushEnabled = false
        ringsEnabled = false
        callOpen = false
        app.calls.leave()
        offline = false
        app.taps.tryReceive()
        app.tokenChanges.tryReceive()
        if (changeServer || config == null) {
            config = null
            origin = null
        }
    }

    private suspend fun expire() {
        val token = api?.session?.pushToken
        clear(false)
        runCatching { store.save(null) }
        if (token != null) attempt { Push.delete() }
        notice = "Your session expired. Sign in again."
    }

    private suspend fun attempt(task: suspend () -> Unit) = try {
        withTimeoutOrNull(5_000) { task(); true } ?: false
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    fun signOut(changeServer: Boolean) = action {
        val previous = api
        // Leave a huddle first, so the server hears it while the session is still valid.
        val left = app.calls.leave()
        store.save(null)
        clear(changeServer)
        if (previous != null) {
            if (left != null) attempt { left.join() }
            val revocation = previous.session?.let(::revocationBody)
            if (revocation != null) attempt { previous.unregisterPush(revocation) }
            val loggedOut = attempt { previous.logout() }
            if (revocation != null) attempt { Push.delete() }
            if (!loggedOut) notice = "Signed out on this device. Couldn’t confirm server sign-out."
        }
    }

    fun back() {
        if (busy) return
        revision++
        notice = null
        if (panel == Panel.THREAD) {
            closeThread()
            panel = Panel.ROOM
        } else leaveRoom()
    }

    // The conversation went away while open: it was left, deleted or access ended.
    private fun exitRoom() {
        revision++
        notice = null
        leaveRoom()
    }

    private fun leaveRoom() {
        closeThread()
        room?.let { drafts[it.id] = draft }
        panel = Panel.INBOX
        room = null
        history = Page(emptyList(), false)
        highlight = null
        anchor = null
        draft = ""
    }

    private fun closeThread() {
        thread?.let { if (threadDraft.isEmpty()) threadDrafts.remove(it.rootId) else threadDrafts[it.rootId] = threadDraft }
        thread = null
        threadDraft = ""
        alsoSend = false
        threadNote = null
    }

    fun showPeople() { if (!busy) panel = Panel.PEOPLE }

    fun showAccount() = action {
        panel = Panel.ACCOUNT
        preferences = client.preferences()
        // The push choices follow the server's current settings.
        val fresh = try {
            Api(client.origin).config()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        if (fresh != null) config = fresh
    }

    fun toggleDnd() = action {
        val until = if (preferences?.paused == true) null else Instant.now().plusSeconds(3600).toString()
        preferences = client.dnd(until)
    }

    private suspend fun open(target: Conversation, at: String? = null) {
        val selected = if (target.joined) target else client.join(target.id)
        val page = client.history(selected.id)
        closeThread()
        room?.let { drafts[it.id] = draft }
        // A conversation in another workspace, such as one a notification named, switches there.
        selection?.open(selected)
        room = selected
        rooms = rooms.orEmpty().filterNot { it.id == selected.id } + selected
        history = page
        highlight = at
        anchor = at
        unreadMarker = selected.firstUnreadId
        draft = drafts[selected.id].orEmpty()
        panel = Panel.ROOM
    }

    fun select(target: Conversation) = action { open(target) }
    // New direct messages and channels go to the workspace shown (servers with workspaces).
    fun direct(person: Person) = action { open(client.dm(person.id, workspaces?.current?.id)) }
    fun createChannel(name: String) = action { open(client.createChannel(name, workspaces?.current?.id)) }

    // Show another of my workspaces in the inbox.
    fun showWorkspace(workspace: Workspace) {
        if (!busy) selection?.show(workspace.id)
    }

    // Join a workspace I may join (an open one, or any for server administrators), then show it.
    fun joinWorkspace(workspace: Workspace) = action {
        val joined = client.joinWorkspace(workspace.id)
        loadDirectory(client)
        selection?.show(joined.id)
    }

    // My role in a conversation's workspace: owner, admin, member or guest.
    fun roleIn(target: Conversation): String? {
        val id = target.workspaceId ?: return null
        return workspaces?.role(id) ?: me?.let { people[it.id]?.workspaces?.get(id) }
    }

    // The directory as each poll loads it: conversations, people and workspaces.
    private suspend fun loadDirectory(active: Api): List<Conversation> = coroutineScope {
        val inbox = async { active.conversations() }
        val directory = async { active.people() }
        val teams = async { active.workspaces() }
        val list = inbox.await()
        val users = directory.await()
        val known = teams.await()
        rooms = list
        people = users
        selection?.update(known)
        list
    }

    fun older() = action {
        val before = history.messages.firstOrNull()?.id ?: return@action
        history = history.older(client.history(checkNotNull(room).id, before))
    }

    fun edit(text: String) { if (text.length <= 50_000) draft = text }

    fun send() = action {
        val id = checkNotNull(room).id
        if (draft.isBlank()) return@action
        val message = client.send(id, draft)
        history = history.copy(messages = (history.messages + message).distinctBy { it.id })
        draft = ""
        drafts.remove(id)
    }

    fun toggleMute() = action {
        val selected = checkNotNull(room)
        client.mute(selected.id, !selected.muted)
        room = selected.copy(muted = !selected.muted)
        rooms = rooms?.map { if (it.id == selected.id) checkNotNull(room) else it }
    }

    fun react(message: Message, emoji: String) = action {
        val self = checkNotNull(me).id
        val mine = message.reactions.any { it.emoji == emoji && self in it.userIds }
        client.react(message.id, emoji, !mine)
        // The same message can show in the conversation and in its thread.
        val change = { item: Message ->
            if (item.id != message.id) item else {
                val reactions = item.reactions.filterNot { it.emoji == emoji }
                val users = item.reactions.find { it.emoji == emoji }?.userIds.orEmpty()
                val updated = if (mine) users - self else (users + self).distinct()
                item.copy(reactions = if (updated.isEmpty()) reactions else reactions + Reaction(emoji, updated))
            }
        }
        history = history.copy(messages = history.messages.map(change))
        thread?.let { open -> open.log?.let { thread = open.with(it.updated(change)) } }
    }

    // Keep the conversation's copy of a message current, such as a root's reply count or a
    // huddle notice's state.
    private fun merge(message: Message) {
        if (room?.id == message.conversationId) history = history.updated(message)
    }

    // Null when the thread is gone: deleted, or no longer the thread of this root.
    private suspend fun threadPage(active: Api, roomId: String, rootId: String, after: String?, limit: Int) = try {
        active.thread(roomId, rootId, after, limit).takeIf { it.root.id == rootId }
    } catch (e: HttpFailure) {
        if (e.status == 404) null else throw e
    }

    // The thread a message belongs to. A reply opens its root's thread, highlighted there.
    fun openThread(message: Message) = action {
        val selected = checkNotNull(room)
        anchor = message.id
        showThread(selected, message.threadRoot, message.id.takeIf { it != message.threadRoot })
    }

    private suspend fun showThread(selected: Conversation, rootId: String, at: String?, seek: Boolean = false) {
        var log = threadPage(client, selected.id, rootId, null, ThreadLog.PAGE)?.let(ThreadLog::of)
        if (seek && at != null && log != null) log = seek(selected.id, log, at)
        closeThread()
        thread = OpenThread(selected.id, rootId, at, log)
        threadDraft = threadDrafts[rootId].orEmpty()
        panel = Panel.THREAD
        log?.let { merge(it.root) }
    }

    // Page through a thread until a reply is loaded, within bounds. Stop quietly on failure:
    // the thread still opens with what has loaded.
    private suspend fun seek(roomId: String, first: ThreadLog, target: String): ThreadLog {
        var log = first
        repeat(SEEK_PAGES) {
            val after = log.replies.lastOrNull()?.id
            if (log.has(target) || !log.hasMore || after == null) return log
            val next = try {
                threadPage(client, roomId, log.root.id, after, ThreadLog.POLL_LIMIT)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            } ?: return log
            log = log.more(next)
        }
        return log
    }

    fun moreReplies() = action {
        val open = checkNotNull(thread)
        val log = checkNotNull(open.log)
        val after = log.replies.lastOrNull()?.id ?: return@action
        val next = try {
            threadPage(client, open.roomId, open.rootId, after, ThreadLog.PAGE)?.let(log::more)
        } catch (e: HttpFailure) {
            if (!invalidCursor(e)) throw e
            // The last loaded reply was deleted meanwhile: start again from the first page.
            threadPage(client, open.roomId, open.rootId, null, ThreadLog.PAGE)?.let(ThreadLog::of)
        }
        thread = open.with(next)
        next?.let { merge(it.root) }
    }

    fun editThread(text: String) { if (text.length <= 50_000) threadDraft = text }

    fun sendReply() = action {
        val open = checkNotNull(thread)
        val log = checkNotNull(open.log)
        if (threadDraft.isBlank()) return@action
        // Where only managers post to the conversation, other people's replies stay in the thread.
        val also = alsoSend && room?.let { canPost(it, roleIn(it), checkNotNull(me)) } != false
        val only = keepsInThread(threadOnlyReplies, also)
        val message = try {
            client.send(open.roomId, threadDraft, open.rootId, only)
        } catch (e: HttpFailure) {
            if (!predatesThreadOnly(e, only)) throw e
            // This server shows every reply in the conversation. Keep the draft and let the
            // sender decide whether to post it there.
            threadOnlyReplies = false
            alsoSend = false
            threadNote = THREAD_ONLY_NOTE
            return@action
        }
        val next = log.added(message)
        thread = open.with(next)
        threadDraft = ""
        threadDrafts.remove(open.rootId)
        alsoSend = false
        threadNote = null
        merge(next.root)
        if (!message.threadOnly && room?.id == open.roomId) {
            history = history.copy(messages = (history.messages + message).distinctBy { it.id })
        }
    }

    // One poll of the open thread.
    private suspend fun refreshThread(active: Api, open: OpenThread): OpenThread {
        val log = checkNotNull(open.log)
        val after = log.pollAfter
        return try {
            open.with(threadPage(active, open.roomId, open.rootId, after, ThreadLog.POLL_LIMIT)?.let { log.polled(it, after) })
        } catch (e: HttpFailure) {
            if (!invalidCursor(e)) throw e
            open.with(threadPage(active, open.roomId, open.rootId, null, ThreadLog.PAGE)?.let(ThreadLog::of))
        }
    }

    // The latest page doesn't include older notices, which would otherwise stay "in progress"
    // after their huddle ends. Refresh a few through their thread root; drop deleted ones.
    private suspend fun refreshNotices(active: Api, roomId: String, latest: Page, current: Int) = coroutineScope {
        val polled = latest.messages.mapTo(HashSet()) { it.id }
        val skip = thread?.takeIf { panel == Panel.THREAD }?.rootId
        val stale = history.messages.filter { it.huddleState?.live == true && it.id !in polled && it.id != skip }
            .takeLast(NOTICE_REFRESHES)
        if (stale.isEmpty()) return@coroutineScope
        val updates = stale.map { notice ->
            async<Pair<String, Message?>?> {
                try {
                    active.thread(roomId, notice.id, limit = 1).root.takeIf { it.id == notice.id }?.let { notice.id to it }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: HttpFailure) {
                    if (e.status == 404) notice.id to null else null
                } catch (_: Exception) {
                    null
                }
            }
        }.awaitAll().filterNotNull().toMap()
        if (updates.isEmpty() || current != revision || room?.id != roomId) return@coroutineScope
        history = history.copy(messages = history.messages.mapNotNull { if (it.id in updates) updates[it.id] else it })
    }

    // Called from the visible chat's RESUMED lifecycle, not from background polling.
    suspend fun readIfVisible(roomId: String, messageId: String): Boolean {
        val active = api ?: return false
        if (room?.id != roomId || panel != Panel.ROOM || history.messages.lastOrNull()?.id != messageId) return false
        return try {
            active.read(roomId, messageId)
            if (api === active && room?.id == roomId) {
                rooms = rooms?.map { if (it.id == roomId) it.copy(unreadCount = 0, mentionCount = 0, firstUnreadId = null) else it }
            }
            true
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            false
        }
    }

    // Only while resumed. Reload on every resume, including after a long disconnect.
    suspend fun poll(first: Boolean) {
        if (busy || me == null) return
        val active = client
        val current = revision
        val selected = room
        val tap = app.taps.tryReceive().getOrNull()
        if (tap != null && tap.matches(checkNotNull(active.session))) {
            val to = tap.destination
            action {
                active.me()
                // The conversation may be in another workspace, or archived: it opens all the same.
                val target = loadDirectory(active).find { it.id == to.conversationId && it.joined } ?: return@action
                open(target, to.messageId.takeIf { to.threadRootId == null })
                // The thread opens on top: Back returns to the conversation.
                to.threadRootId?.let { showThread(target, it, to.messageId, seek = true) }
            }
            return
        }
        if (pushEnabled && (first || app.tokenChanges.tryReceive().isSuccess)) {
            reconcilePush()
            return
        }
        val open = thread?.takeIf { panel == Panel.THREAD && it.log != null }
        try {
            coroutineScope {
                val inbox = async { active.conversations() }
                val directory = async { active.people() }
                val teams = async { active.workspaces() }
                val page = selected?.let { async { active.history(it.id) } }
                val replies = open?.let { async { refreshThread(active, it) } }
                val list = inbox.await()
                val users = directory.await()
                val known = teams.await()
                val latest = page?.await()
                val fresh = replies?.await()
                if (current != revision) return@coroutineScope
                rooms = list
                people = users
                selection?.update(known)
                if (selected != null && latest != null) {
                    val entry = list.find { it.id == selected.id && it.joined }
                    if (entry == null) exitRoom() else {
                        room = entry
                        history = history.refreshed(latest)
                        if (fresh != null && thread?.rootId == fresh.rootId) {
                            thread = fresh
                            fresh.log?.let { merge(it.root) }
                        }
                    }
                }
                offline = false
                if (selected != null && latest != null && room?.id == selected.id) {
                    refreshNotices(active, selected.id, latest, current)
                }
                if (current == revision) refreshCall(active, list)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (current != revision) return
            if (e is HttpFailure && e.status == 401) action { expire() }
            else if (e is HttpFailure && e.status == 404 && room != null) {
                exitRoom()
                notice = "This conversation is no longer available."
            } else offline = true
        }
    }

    private fun notificationsAllowed() = app.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    private suspend fun save(next: Session) {
        store.save(next)
        api = Api(client.origin, next)
        pushEnabled = next.pushToken != null
        ringsEnabled = next.pushRings
    }

    // How this server's push reaches this build (none, its own Firebase account or the relay
    // compiled in), and whether to ask it to ring: only with a push provider in this build.
    val pushMode get() = config?.pushMode() ?: PushMode.NONE

    private fun rings(settings: ServerConfig?, mode: PushMode) = settings?.rings(Push.available, mode) == true

    // Whether enabling push here would register for rings: the microphone is asked for then too.
    val ringsOffered get() = rings(config, pushMode)

    private fun wanted(settings: ServerConfig, mode: PushMode, token: String) =
        PushState(mode, token, rings(settings, mode), settings.push.relay?.serverKey.takeIf { mode == PushMode.RELAY })

    // Start or join a conversation's huddle, from the user's tap. The microphone is on when
    // Android allows it. Joining another huddle leaves the current one.
    fun startHuddle(target: Conversation) {
        val user = me ?: return
        val active = api ?: return
        // Archived channels start or join no huddles.
        if (config?.callsEnabled != true || !target.joined || target.archived) return
        app.calls.join(active, user.id, target, target.id, people)
        callOpen = app.calls.call != null
    }

    fun leaveHuddle() {
        app.calls.leave()
        callOpen = false
    }

    // The huddle chat is the thread of its notice.
    fun openHuddleChat() = action {
        val call = app.calls.call ?: return@action
        val notice = call.notice ?: return@action
        val target = room?.takeIf { it.id == call.conversationId }
            ?: rooms?.find { it.id == call.conversationId && it.joined } ?: return@action
        if (room?.id != target.id) open(target)
        callOpen = false
        showThread(target, notice.id, null)
    }

    // Keep the call's notice current (who is in it, its start) and leave a conversation that
    // went away. Failures leave things as they are until the next poll.
    private suspend fun refreshCall(active: Api, list: List<Conversation>) {
        val call = app.calls.call ?: return
        if (call.me != me?.id) return
        if (list.none { it.id == call.conversationId && it.joined }) {
            leaveHuddle()
            notice = "This conversation is no longer available."
            return
        }
        val known = call.notice?.id
        val loaded = if (room?.id == call.conversationId) history.messages else emptyList()
        loaded.lastOrNull { if (known != null) it.id == known else it.huddle && it.huddleState?.live == true }
            ?.let { return app.calls.update(it) }
        if (known == null) return
        val fresh = try {
            active.thread(call.conversationId, known, limit = 1).root
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return
        }
        if (app.calls.call?.conversationId == call.conversationId) app.calls.update(fresh)
    }

    fun enablePush(expected: Person) = action {
        val settings = config ?: return@action
        val mode = settings.pushMode()
        if (me !== expected || !Push.available || mode == PushMode.NONE || pushEnabled) return@action
        if (!notificationsAllowed()) {
            notice = "Allow notifications in Android settings first."
            return@action
        }
        client.me()
        val token = withTimeoutOrNull(20_000) { Push.fresh() } ?: throw IOException()
        try {
            // A new opt-in gets a new content key: opting out deleted the previous ones.
            val session = checkNotNull(client.session).withoutPush()
            val start = if (mode == PushMode.LEGACY) session else session.rotated(ContentKey.generate(System.currentTimeMillis()))
            register(start, wanted(settings, mode, token), saveFirst = false)
        } catch (e: Exception) {
            attempt { Push.delete() }
            throw e
        }
    }

    // Puts this phone's registration on the server, then remembers it. A refresh saves a new
    // content key first: the server may take it even if its answer is lost.
    private suspend fun register(start: Session, wanted: PushState, saveFirst: Boolean) {
        if (saveFirst) save(start)
        val now = System.currentTimeMillis()
        val body = withContext(Dispatchers.Default) {
            registration(wanted, start.pushKey, BuildConfig.APPLICATION_ID, RelayConfig.compiled, now)
        }
        client.registerPush(body)
        save(start.registered(wanted, now))
        launchRefresh = false
    }

    fun disablePush() = action { turnOffPush() }

    // Opt-out deletes the registration's content keys at once, and the registration if it can.
    private suspend fun turnOffPush() {
        val session = client.session ?: return
        val revocation = revocationBody(session) ?: return
        save(session.withoutPush())
        val removed = attempt { client.unregisterPush(revocation) }
        attempt { Push.delete() }
        if (!removed) notice = "Notifications are off here. Couldn’t confirm removal on the server."
    }

    // On each return to the foreground and when FCM changes the token: follow the server's push
    // settings and register again when due (docs/push-protocol.md "Registering"). Failures are
    // quiet, short of an expired session: the next foreground tries again.
    private fun reconcilePush() = action {
        if (!Push.available || !notificationsAllowed()) return@action turnOffPush()
        val active = client
        try {
            val settings = Api(active.origin).config()
            config = settings
            val mode = settings.pushMode()
            if (mode == PushMode.NONE) return@action turnOffPush()
            val token = withTimeoutOrNull(10_000) { Push.current() } ?: return@action
            val session = checkNotNull(active.session)
            val wanted = wanted(settings, mode, token)
            val now = System.currentTimeMillis()
            when (session.refresh(wanted, now, launchRefresh)) {
                Refresh.NONE -> Unit
                Refresh.REGISTER -> {
                    active.me()
                    register(session, wanted, saveFirst = false)
                }
                Refresh.NEW_KEY -> {
                    active.me()
                    register(session.rotated(ContentKey.generate(now)), wanted, saveFirst = true)
                }
            }
            launchRefresh = false
        } catch (e: CancellationException) {
            throw e
        } catch (e: HttpFailure) {
            if (e.status == 401) throw e
        } catch (_: Exception) {
            // Offline, or the server refused: keep what it has until the next try.
        }
    }
}
