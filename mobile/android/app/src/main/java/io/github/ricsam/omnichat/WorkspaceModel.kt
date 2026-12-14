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
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.time.Instant
import javax.net.ssl.SSLException

enum class Panel { INBOX, ROOM, ACCOUNT, PEOPLE }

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
    var workspace by mutableStateOf<Workspace?>(null)
        private set
    var me by mutableStateOf<Person?>(null)
        private set
    var people by mutableStateOf<Map<String, Person>>(emptyMap())
        private set
    var rooms by mutableStateOf<List<Conversation>?>(null)
        private set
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
    var reply by mutableStateOf<Message?>(null)
    var preferences by mutableStateOf<Preferences?>(null)
        private set
    var pushEnabled by mutableStateOf(false)
        private set

    init { restore() }

    private fun errorText(error: Exception): String = when (error) {
        is HttpFailure -> when (error.status) {
            in 300..399 -> "Redirect refused. Use your workspace’s exact HTTPS address."
            401 -> "Check your email and password."
            403 -> "Access denied. Check the server’s public address."
            404 -> "Not found. Check the workspace address or your access."
            429 -> "Too many requests. Try again in a minute."
            else -> "The server could not complete the request (${error.status})."
        }
        is SSLException -> "Couldn’t verify this server’s secure connection."
        is IOException -> "Can’t reach the server. Check your connection and try again."
        else -> "Couldn’t complete the request. Check the workspace and try again."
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
        workspace = Api(server).workspace()
        install(saved, user)
    }

    fun connect(address: String) = action {
        cancelBrowser()
        val parsed = Origin.parse(address)
        if (parsed == null) {
            notice = "Use https://host or https://host:port, without a path."
            return@action
        }
        val info = Api(parsed).workspace()
        origin = parsed
        workspace = info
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
        val config = workspace ?: return null
        if (busy || loading || me != null || api != null || !config.mobileOidc || provider !in config.providers) return null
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
        if (grant == null || busy || loading || api != null || workspace?.mobileOidc != true) {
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
        people = emptyMap()
        history = Page(emptyList(), false)
        unreadMarker = null
        drafts.clear()
        draft = ""
        reply = null
        preferences = null
        pushEnabled = false
        offline = false
        app.taps.tryReceive()
        app.tokenChanges.tryReceive()
        if (changeServer || workspace == null) {
            workspace = null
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
        store.save(null)
        clear(changeServer)
        if (previous != null) {
            val token = previous.session?.pushToken
            if (token != null) attempt { previous.register(token, false) }
            val loggedOut = attempt { previous.logout() }
            if (token != null) attempt { Push.delete() }
            if (!loggedOut) notice = "Signed out on this device. Couldn’t confirm server sign-out."
        }
    }

    fun back() {
        if (busy) return
        revision++
        notice = null
        room?.let { drafts[it.id] = draft }
        panel = Panel.INBOX
        room = null
        history = Page(emptyList(), false)
        draft = ""
        reply = null
    }

    fun showPeople() { if (!busy) panel = Panel.PEOPLE }

    fun showAccount() = action {
        panel = Panel.ACCOUNT
        preferences = client.preferences()
    }

    fun toggleDnd() = action {
        val until = if (preferences?.paused == true) null else Instant.now().plusSeconds(3600).toString()
        preferences = client.dnd(until)
    }

    private suspend fun open(target: Conversation) {
        val selected = if (target.joined) target else client.join(target.id)
        val page = client.history(selected.id)
        room?.let { drafts[it.id] = draft }
        room = selected
        rooms = rooms.orEmpty().filterNot { it.id == selected.id } + selected
        history = page
        unreadMarker = selected.firstUnreadId
        draft = drafts[selected.id].orEmpty()
        reply = null
        panel = Panel.ROOM
    }

    fun select(target: Conversation) = action { open(target) }
    fun direct(person: Person) = action { open(client.dm(person.id)) }
    fun createChannel(name: String) = action { open(client.createChannel(name)) }

    fun older() = action {
        val before = history.messages.firstOrNull()?.id ?: return@action
        history = history.older(client.history(checkNotNull(room).id, before))
    }

    fun edit(text: String) { if (text.length <= 50_000) draft = text }

    fun send() = action {
        val id = checkNotNull(room).id
        if (draft.isBlank()) return@action
        val message = client.send(id, draft, reply?.id)
        history = history.copy(messages = (history.messages + message).distinctBy { it.id })
        draft = ""
        drafts.remove(id)
        reply = null
    }

    fun toggleMute() = action {
        val selected = checkNotNull(room)
        client.mute(selected.id, !selected.muted)
        room = selected.copy(muted = !selected.muted)
        rooms = rooms?.map { if (it.id == selected.id) checkNotNull(room) else it }
    }

    fun react(message: Message, emoji: String) = action {
        val mine = message.reactions.any { it.emoji == emoji && me?.id in it.userIds }
        client.react(message.id, emoji, !mine)
        val reactions = message.reactions.filterNot { it.emoji == emoji }
        val users = message.reactions.find { it.emoji == emoji }?.userIds.orEmpty()
        val self = checkNotNull(me).id
        val updated = if (mine) users - self else users + self
        val next = if (updated.isEmpty()) reactions else reactions + Reaction(emoji, updated)
        history = history.copy(messages = history.messages.map {
            if (it.id == message.id) it.copy(reactions = next) else it
        })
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
            action {
                active.me()
                active.conversations().find { it.id == tap.conversationId && it.joined }?.let { open(it) }
            }
            return
        }
        if (pushEnabled && (first || app.tokenChanges.tryReceive().isSuccess)) {
            reconcilePush()
            return
        }
        try {
            coroutineScope {
                val inbox = async { active.conversations() }
                val directory = async { active.people() }
                val page = selected?.let { async { active.history(it.id) } }
                val list = inbox.await()
                val users = directory.await()
                val latest = page?.await()
                if (current != revision) return@coroutineScope
                rooms = list
                people = users
                if (selected != null && latest != null) {
                    val entry = list.find { it.id == selected.id && it.joined }
                    if (entry == null) back() else {
                        room = entry
                        history = history.refreshed(latest)
                    }
                }
                offline = false
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (current != revision) return
            if (e is HttpFailure && e.status == 401) action { expire() }
            else if (e is HttpFailure && e.status == 404 && room != null) {
                back()
                notice = "This conversation is no longer available."
            } else offline = true
        }
    }

    private fun notificationsAllowed() = app.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    private suspend fun saveToken(value: String?) {
        val next = checkNotNull(client.session).copy(pushToken = value)
        store.save(next)
        api = Api(client.origin, next)
        pushEnabled = value != null
    }

    fun enablePush(expected: Person) = action {
        if (me !== expected || !Push.available || workspace?.push?.android != true || pushEnabled) return@action
        if (!notificationsAllowed()) {
            notice = "Allow notifications in Android settings first."
            return@action
        }
        client.me()
        val token = withTimeoutOrNull(20_000) { Push.fresh() } ?: throw IOException()
        try {
            client.register(token, true)
            saveToken(token)
        } catch (e: Exception) {
            attempt { Push.delete() }
            throw e
        }
    }

    fun disablePush() = action {
        val token = client.session?.pushToken ?: return@action
        saveToken(null)
        val removed = attempt { client.register(token, false) }
        attempt { Push.delete() }
        if (!removed) notice = "Notifications are off here. Couldn’t confirm removal on the server."
    }

    private fun reconcilePush() {
        if (!Push.available || !notificationsAllowed() || workspace?.push?.android != true) {
            disablePush()
            return
        }
        action {
            val token = withTimeoutOrNull(10_000) { Push.current() } ?: throw IOException()
            if (token != client.session?.pushToken) {
                client.me()
                client.register(token, true)
                saveToken(token)
            }
        }
    }
}
