package io.github.ricsam.omnichat

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.add
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val COOKIE = "__Host-omnichat_session"
private const val MAX_BYTES = 12L * 1024 * 1024
private const val ERROR_BYTES = 4096L
private const val ERROR_CHARS = 200
private val sessionToken = Regex("[a-zA-Z0-9_-]{43}")
private val json = Json { ignoreUnknownKeys = true }
private val jsonType = "application/json; charset=utf-8".toMediaType()
private val transport = OkHttpClient()

// OkHttp can replay buffered bodies on a 503 with Retry-After: 0 even when connection
// retries are off. Neither a login code nor another mutation should be sent twice.
private class Mutation(data: JsonObject?) : RequestBody() {
    private val bytes = (data?.toString() ?: "{}").encodeToByteArray()
    override fun isOneShot() = true
    override fun contentType() = jsonType
    override fun contentLength() = bytes.size.toLong()
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

@Serializable private class UserResponse(val user: Person)
@Serializable private class Directory(val users: List<Person>)
@Serializable private class Inbox(val conversations: List<Conversation>)
@Serializable private class RoomResponse(val conversation: Conversation)
@Serializable private class Joined(val workspace: Workspace)
@Serializable private class Post(val message: Message)
@Serializable private class Announced(val message: Message? = null)

class HttpFailure(val status: Int, val error: String? = null) : IOException("HTTP $status")

// Keep only a bounded `{error}` string from an error body, so callers can recognize specific
// refusals such as "Invalid thread cursor". Anything else, including truncated JSON, is dropped.
private fun errorText(response: Response): String? = try {
    val body = json.parseToJsonElement(response.peekBody(ERROR_BYTES).string()) as? JsonObject
    (body?.get("error") as? JsonPrimitive)?.takeIf { it.isString }?.content?.take(ERROR_CHARS)
} catch (_: Exception) {
    null
}

// A client can't be retargeted. A public client never sees cookies; an authenticated one
// can send only its own login cookie and only to its exact HTTPS origin (including port).
class Api(
    val origin: Origin,
    val session: Session? = null,
    base: OkHttpClient = transport,
) {
    init {
        if (session != null) {
            require(session.server == origin.value && sessionToken.matches(session.cookie))
            require(validId(session.userId))
        }
    }

    private val http = base.newBuilder()
        .cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(18, TimeUnit.SECONDS)
        .build()

    private class Payload(val text: String, val cookies: List<Cookie>)

    private suspend fun request(
        route: String,
        method: String = "GET",
        data: JsonObject? = null,
        params: Map<String, String?> = emptyMap(),
    ): Payload {
        // All routes are constants with UUID-only segments. Never resolve a supplied URL.
        val url = origin.url.newBuilder().addPathSegment("api").addPathSegments(route).apply {
            params.forEach { (key, value) -> if (value != null) addQueryParameter(key, value) }
        }.build()
        val body = if (method == "GET") null else Mutation(data)
        val builder = Request.Builder().url(url).method(method, body)
            .header("Accept", "application/json")
            .header("Origin", origin.value)
        if (session != null) {
            if (!session.current()) throw HttpFailure(401)
            builder.header("Cookie", "$COOKIE=${session.cookie}")
        }
        val call = http.newCall(builder.build())
        return suspendCancellableCoroutine { result ->
            result.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = result.resumeWithException(e)

                override fun onResponse(call: Call, response: Response) {
                    result.resumeWith(runCatching {
                        response.use {
                            if (!it.isSuccessful) throw HttpFailure(it.code, errorText(it))
                            val source = checkNotNull(it.body).source()
                            // Also caps transparent gzip decompression and chunked responses.
                            check(!source.request(MAX_BYTES + 1))
                            Payload(source.readUtf8(), Cookie.parseAll(url, it.headers))
                        }
                    })
                }
            })
        }
    }

    private suspend inline fun <reified T> decode(payload: Payload): T = withContext(Dispatchers.Default) {
        json.decodeFromString<T>(payload.text)
    }

    private fun id(value: String) = value.also { require(validId(it)) }

    suspend fun config(): ServerConfig {
        val info = decode<ServerConfig>(request("config"))
        require(info.name.isNotBlank())
        return info.copy(providers = info.providers.filter { validId(it.id) && it.label.isNotBlank() }.distinctBy { it.id })
    }

    suspend fun login(email: String, password: String): Pair<Session, Person> {
        check(session == null)
        val payload = request("auth/login", "POST", buildJsonObject {
            put("email", email.trim())
            put("password", password)
        })
        return credentials(payload)
    }

    internal suspend fun exchange(grant: BrowserLogin.Exchange): Pair<Session, Person> {
        check(session == null && origin === grant.origin)
        return credentials(request("auth/oidc/mobile/exchange", "POST", buildJsonObject {
            put("code", grant.code)
            put("verifier", grant.verifier)
            put("state", grant.state)
        }))
    }

    private suspend fun credentials(payload: Payload): Pair<Session, Person> {
        val user = decode<UserResponse>(payload).user
        val cookie = payload.cookies.single { it.name == COOKIE }
        require(cookie.hostOnly && cookie.secure && cookie.httpOnly && cookie.path == "/")
        require(cookie.persistent && cookie.expiresAt > System.currentTimeMillis() && sessionToken.matches(cookie.value))
        return Session(origin.value, id(user.id), cookie.value, cookie.expiresAt) to user
    }

    suspend fun me(): Person {
        val person = decode<UserResponse>(request("me")).user
        if (person.id != session?.userId) throw HttpFailure(401)
        return person
    }

    suspend fun logout() { request("auth/logout", "POST") }

    suspend fun people() = decode<Directory>(request("users")).users.associateBy { id(it.id) }

    suspend fun conversations() = decode<Inbox>(request("conversations")).conversations.distinctBy { id(it.id) }

    // My workspaces and those I may join, or null for a server before workspaces, which has no
    // such route (0.5.0 and earlier answer 404).
    suspend fun workspaces(): WorkspaceList? {
        val list = try {
            decode<WorkspaceList>(request("workspaces"))
        } catch (e: HttpFailure) {
            if (e.status == 404) return null else throw e
        }
        val mine = list.workspaces.distinctBy { id(it.id) }
        return WorkspaceList(mine, list.joinable.distinctBy { id(it.id) }.filter { open -> mine.none { it.id == open.id } })
    }

    suspend fun joinWorkspace(workspace: String) =
        decode<Joined>(request("workspaces/${id(workspace)}/join", "POST")).workspace.also { require(it.id == workspace) }

    suspend fun join(room: String) = decode<RoomResponse>(request("conversations/${id(room)}/join", "POST"))
        .conversation.also { require(it.joined && it.id == room) }

    // A public channel, in `workspace` on servers with workspaces. Older servers refuse unknown
    // fields, so the field is sent only with a workspace.
    suspend fun createChannel(name: String, workspace: String? = null) = decode<RoomResponse>(request("conversations", "POST", buildJsonObject {
        put("name", name.trim())
        workspace?.let { put("workspaceId", id(it)) }
    })).conversation.also { require(it.joined && !it.direct && validId(it.id) && (workspace == null || it.workspaceId == workspace)) }

    suspend fun dm(user: String, workspace: String? = null) = decode<RoomResponse>(request("dms", "POST", buildJsonObject {
        putJsonArray("userIds") { add(id(user)) }
        workspace?.let { put("workspaceId", id(it)) }
    })).conversation.also {
        require(it.joined && it.direct && user in it.memberIds && validId(it.id) && (workspace == null || it.workspaceId == workspace))
    }

    suspend fun history(room: String, before: String? = null): Page {
        val page = decode<Page>(request(
            "conversations/${id(room)}/messages",
            params = mapOf("limit" to "50", "before" to before?.let(::id)),
        ))
        check(page.messages.all { validId(it.id) && it.conversationId == room })
        check(page.messages.distinctBy { it.id }.size == page.messages.size)
        return page
    }

    // A message in the conversation, or with `root` a reply in that message's thread: replying
    // happens in threads. `threadOnly` keeps a reply in its thread. Servers before 0.3.0 reject
    // the field, and its absence means the same to every server, so it is sent only when true.
    suspend fun send(room: String, text: String, root: String? = null, threadOnly: Boolean = false): Message {
        require(!threadOnly || root != null)
        val payload = request("conversations/${id(room)}/messages", "POST", buildJsonObject {
            put("markdown", text)
            root?.let { put("replyToId", id(it)) }
            if (threadOnly) put("threadOnly", true)
        })
        return decode<Post>(payload).message.also { require(it.conversationId == room && validId(it.id)) }
    }

    // `message` may be a thread's root or one of its replies; the server answers with the root.
    suspend fun thread(room: String, message: String, after: String? = null, limit: Int = ThreadLog.PAGE): ThreadPage {
        require(limit in 1..100 && validId(room))
        val page = decode<ThreadPage>(request(
            "messages/${id(message)}/thread",
            params = mapOf("limit" to limit.toString(), "after" to after?.let(::id)),
        ))
        val all = listOf(page.root) + page.messages
        check(all.all { validId(it.id) && it.conversationId == room })
        check(all.distinctBy { it.id }.size == all.size)
        return page
    }

    suspend fun decline(message: String): Message {
        val payload = request("messages/${id(message)}/huddle/decline", "POST")
        return decode<Post>(payload).message.also { require(it.id == message && validId(it.conversationId)) }
    }

    // A short-lived LiveKit grant for the conversation's huddle room (503: calls not configured).
    suspend fun call(room: String): CallGrant =
        decode<CallGrant>(request("conversations/${id(room)}/call", "POST")).also { require(validGrant(it)) }

    // After connecting to LiveKit: starts the huddle or returns the live one's notice (null if deleted).
    suspend fun connected(room: String): Message? =
        decode<Announced>(request("conversations/${id(room)}/call/connected", "POST")).message
            ?.also { require(it.conversationId == room && validId(it.id)) }

    // A hint after leaving: the server checks the room itself a moment later.
    suspend fun left(room: String) { request("conversations/${id(room)}/call/left", "POST") }

    suspend fun read(room: String, message: String) {
        request("conversations/${id(room)}/read", "PUT", buildJsonObject { put("messageId", id(message)) })
    }

    suspend fun mute(room: String, muted: Boolean) {
        request("conversations/${id(room)}/mute", "PUT", buildJsonObject { put("muted", muted) })
    }

    suspend fun react(message: String, emoji: String, add: Boolean) {
        request("messages/${id(message)}/reactions", if (add) "PUT" else "DELETE", buildJsonObject {
            put("emoji", emoji)
        })
    }

    suspend fun preferences(): Preferences = decode(request("me/notifications"))

    suspend fun dnd(until: String?): Preferences = decode(request("me/notifications", "PUT", buildJsonObject {
        put("dndUntil", until)
    }))

    // PUT and DELETE /api/push/device with bodies from registrationBody and revocationBody: a
    // sealed relay registration, a token, or a token as before 0.5.0 (PushRegistration.kt).
    suspend fun registerPush(body: JsonObject) { request("push/device", "PUT", body) }

    suspend fun unregisterPush(body: JsonObject) { request("push/device", "DELETE", body) }
}
