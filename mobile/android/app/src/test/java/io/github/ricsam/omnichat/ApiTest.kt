package io.github.ricsam.omnichat

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.time.Instant
import java.util.concurrent.TimeUnit

class ApiTest {
    private val user = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val room = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val msg = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val person = """{"id":"$user","name":"Teammate","email":"user@example.org","role":"member"}"""
    private val post = """{"id":"$msg","conversationId":"$room","author":$person,"markdown":"Hi!","createdAt":"2026-04-04T20:45:00Z"}"""
    private val cookie = "__Host-omnichat_session=${"x".repeat(43)}"
    private val server = MockWebServer()
    private lateinit var http: OkHttpClient
    private lateinit var origin: Origin
    private lateinit var session: Session
    private val public get() = Api(origin, base = http)
    private val signedIn get() = Api(origin, session, http)

    @Before fun start() {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val host = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        server.useHttps(host.sslSocketFactory(), false)
        server.start()
        http = OkHttpClient.Builder().sslSocketFactory(client.sslSocketFactory(), client.trustManager).build()
        origin = Origin.parse("https://localhost:${server.port}")!!
        session = Session(origin.value, user, "x".repeat(43), Long.MAX_VALUE)
    }

    @After fun close() { server.shutdown() }

    private fun take(): RecordedRequest = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).also {
        assertEquals(origin.value, it.getHeader("Origin"))
    }

    @Test fun loginReusesOnlyTheSecureSessionAndChecksIdentity() = runBlocking {
        server.enqueue(MockResponse().addHeader("Set-Cookie", "unrelated=should-not-be-sent")
            .addHeader("Set-Cookie", "$cookie; Secure; HttpOnly; SameSite=Lax; Max-Age=604800; Path=/")
            .setBody("""{"user":$person}"""))
        val (remembered, userInfo) = public.login(" user@example.org ", "local test")
        val login = take()
        assertNull(login.getHeader("Cookie"))
        assertEquals("/api/auth/login", login.path)
        assertEquals("POST", login.method)
        assertEquals("user@example.org", Json.parseToJsonElement(login.body.readUtf8()).jsonObject["email"]?.jsonPrimitive?.content)
        assertEquals(user, remembered.userId)
        assertTrue(remembered.current())
        server.enqueue(MockResponse().setBody("""{"user":$person}"""))
        assertEquals(userInfo, Api(origin, remembered, http).me())
        assertEquals(cookie, take().getHeader("Cookie"))
        server.enqueue(MockResponse().setBody("""{"user":${person.replace(user, room)}}"""))
        assertEquals(401, (runCatching { signedIn.me() }.exceptionOrNull() as HttpFailure).status)
        take()
        server.enqueue(MockResponse().setBody("""{"name":"Team","push":{"android":true}}"""))
        assertTrue(public.workspace().push.android)
        assertNull(take().getHeader("Cookie"))
    }

    @Test fun oidcRequiresAdvertisedSupportAndIgnoresInvalidProviderIds() = runBlocking {
        val providers = """[{"id":"$room","label":"Company"},{"id":"../../../auth/login","label":"Ignore"}]"""
        server.enqueue(MockResponse().setBody("""{"name":"Team","providers":$providers}"""))
        val old = public.workspace()
        assertFalse(old.mobileOidc)
        assertEquals(listOf(LoginProvider(room, "Company")), old.providers)
        server.enqueue(MockResponse().setBody("""{"name":"Team","providers":$providers,"mobileOidc":true}"""))
        val current = public.workspace()
        assertTrue(current.mobileOidc)
        assertEquals(old.providers, current.providers)
    }

    private fun grant(): BrowserLogin.Exchange {
        val login = BrowserLogin()
        val state = login.start(origin, room, 1).queryParameter("app_state")!!
        val callback = "io.github.ricsam.omnichat://oauth/callback?server=https%3A%2F%2Flocalhost%3A${server.port}&state=$state&code=${"c".repeat(43)}"
        return checkNotNull(login.consume(callback, origin, 2))
    }

    @Test fun exchangesCodeAtOriginalOriginWithoutBrowserCookies() = runBlocking {
        val grant = grant()
        assertTrue(runCatching { signedIn.exchange(grant) }.isFailure)
        assertTrue(runCatching { Api(Origin.parse("https://example.test")!!, base = http).exchange(grant) }.isFailure)
        server.enqueue(MockResponse().addHeader("Set-Cookie", "$cookie; Secure; HttpOnly; SameSite=Lax; Max-Age=604800; Path=/")
            .setBody("""{"user":$person}"""))
        val (remembered, signedInUser) = public.exchange(grant)
        val request = take()
        assertEquals("POST", request.method)
        assertNull(request.getHeader("Cookie"))
        assertEquals("/api/auth/oidc/mobile/exchange", request.path)
        assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
        val json = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(setOf("code", "verifier", "state"), json.keys)
        assertEquals(grant.code, json["code"]?.jsonPrimitive?.content)
        assertEquals(grant.state, json["state"]?.jsonPrimitive?.content)
        assertEquals(grant.verifier, json["verifier"]?.jsonPrimitive?.content)
        assertEquals(origin.value, remembered.server)
        assertEquals(user, signedInUser.id)
        assertEquals(user, remembered.userId)
        assertEquals(session.cookie, remembered.cookie)
        assertEquals(1, server.requestCount)
    }

    @Test fun exchangeDoesNotRetryRedirectOrAcceptMissingCookie() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(503).addHeader("Retry-After", "0"))
        server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "${origin.value}/elsewhere"))
        server.enqueue(MockResponse().setBody("""{"user":$person}"""))
        for (status in listOf(503, 302)) {
            val result = runCatching { public.exchange(grant()) }
            assertEquals(status, (result.exceptionOrNull() as HttpFailure).status)
        }
        assertTrue(runCatching { public.exchange(grant()) }.isFailure)
        assertEquals(3, server.requestCount)
    }

    @Test fun rejectsInsecureAndExpiredCookies() = runBlocking {
        for (invalid in listOf("HttpOnly; Max-Age=10", "Secure; HttpOnly; Max-Age=0", "Secure; Max-Age=30")) {
            server.enqueue(MockResponse().addHeader("Set-Cookie", "$cookie; Path=/; $invalid").setBody("""{"user":$person}"""))
            assertTrue(runCatching { public.login("a@b.test", "local test") }.isFailure)
        }
        val expired = Api(origin, session.copy(expiresAt = 0), http)
        assertEquals(401, (runCatching { expired.me() }.exceptionOrNull() as HttpFailure).status)
        assertEquals(3, server.requestCount)
    }

    @Test fun loginAndAuthenticatedRequestsNeverFollowRedirects() = runBlocking {
        MockWebServer().use { other ->
            other.start()
            for (method in listOf("login", "auth")) {
                val location = if (method == "login") other.url("/elsewhere").toString() else "${origin.value}/elsewhere"
                server.enqueue(MockResponse().setResponseCode(307).addHeader("Location", location))
                val result = runCatching { if (method == "login") public.login("a@b.test", "local test") else signedIn.me() }
                assertEquals(307, (result.exceptionOrNull() as HttpFailure).status)
            }
            assertEquals(0, other.requestCount)
            assertEquals(2, server.requestCount)
        }
    }

    @Test fun historySendReadAndPushUseExactOriginAndApiPaths() = runBlocking {
        val client = signedIn
        server.enqueue(MockResponse().setBody("""{"messages":[$post],"hasMore":true}"""))
        assertEquals("Hi!", client.history(room, msg).messages.single().body())
        assertEquals("/api/conversations/$room/messages?limit=50&before=$msg", take().path)
        server.enqueue(MockResponse().setBody("""{"message":$post}"""))
        client.send(room, "Hi!")
        val send = take()
        assertEquals(cookie, send.getHeader("Cookie"))
        assertEquals("/api/conversations/$room/messages", send.path)
        assertEquals("POST", send.method)
        // Replying happens in threads: a message in the conversation is only its text.
        assertEquals("""{"markdown":"Hi!"}""", send.body.readUtf8())
        server.enqueue(MockResponse().setBody("{}"))
        client.read(room, msg)
        assertEquals("/api/conversations/$room/read", take().path)
        // Servers before 0.5.0 (legacy push) take the token itself, and revoke by it.
        val legacy = PushState(PushMode.LEGACY, "device", rings = false)
        for (enabled in listOf(true, false)) {
            server.enqueue(MockResponse().setBody("{}"))
            if (enabled) client.registerPush(registrationBody(legacy, null, null))
            else client.unregisterPush(checkNotNull(revocationBody(session.registered(legacy, 1))))
            val req = take()
            assertEquals(if (enabled) "PUT" else "DELETE", req.method)
            assertEquals("/api/push/device", req.path)
            assertEquals("""{"platform":"android","token":"device"}""", req.body.readUtf8())
        }
        server.enqueue(MockResponse().setBody("{}"))
        client.logout()
        assertEquals("/api/auth/logout", take().path)
    }

    @Test fun inboxCreationUnreadAndNotificationSettings() = runBlocking {
        val entry = """{"id":"$room","kind":"channel","name":"team","description":"","private":false,"memberIds":["$user"],"joined":true,"unreadCount":2,"mentionCount":1,"muted":true}"""
        server.enqueue(MockResponse().setBody("""{"conversation":$entry}"""))
        val created = signedIn.createChannel(" team ")
        val create = take()
        assertEquals("/api/conversations", create.path)
        assertEquals("""{"name":"team"}""", create.body.readUtf8())
        server.enqueue(MockResponse().setBody("""{"conversations":[$entry]}"""))
        val current = signedIn.conversations().single()
        assertEquals(created, current)
        assertEquals(2, current.unreadCount)
        assertEquals(1, current.mentionCount)
        assertTrue(current.muted)
        take()
        server.enqueue(MockResponse().setBody("{}"))
        signedIn.mute(room, false)
        assertEquals("""{"muted":false}""", take().body.readUtf8())
        server.enqueue(MockResponse().setBody("""{"dndUntil":null}"""))
        assertFalse(signedIn.dnd(null).paused)
        assertEquals("""{"dndUntil":null}""", take().body.readUtf8())
    }

    @Test fun rejectsCrossConversationPayloadsAndPathTraversal() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"messages":[$post],"hasMore":false}"""))
        assertTrue(runCatching { signedIn.history(user) }.isFailure)
        assertTrue(runCatching { signedIn.history("../../auth/login") }.isFailure)
        assertTrue(runCatching { signedIn.send(room, "Hi", "//elsewhere.test") }.isFailure)
        assertEquals(1, server.requestCount)
    }

    private val root = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private fun item(id: String, conversation: String = room, extra: String = "") =
        """{"id":"$id","conversationId":"$conversation","author":$person,"markdown":"Hi!","createdAt":"2026-04-04T20:45:00Z"$extra}"""

    @Test fun threadPagesUseUuidCursorsAndStayInTheConversation() = runBlocking<Unit> {
        val reply = item(msg, extra = ""","threadRootId":"$root","threadOnly":true,"replyTo":null""")
        server.enqueue(MockResponse().setBody("""{"root":${item(root, extra = ",\"replyCount\":1")},"messages":[$reply],"hasMore":false}"""))
        val page = signedIn.thread(room, root)
        val first = take()
        assertEquals("GET", first.method)
        assertEquals(cookie, first.getHeader("Cookie"))
        assertEquals("/api/messages/$root/thread?limit=50", first.path)
        assertEquals(root, page.root.id)
        assertEquals(1, page.root.replyCount)
        assertTrue(page.messages.single().threadOnly)
        assertEquals(root, page.messages.single().threadRootId)
        server.enqueue(MockResponse().setBody("""{"root":${item(root)},"messages":[],"hasMore":false}"""))
        signedIn.thread(room, root, msg, 100)
        assertEquals("/api/messages/$root/thread?limit=100&after=$msg", take().path)
        // Replies from another conversation, or repeated ones, are refused.
        server.enqueue(MockResponse().setBody("""{"root":${item(root)},"messages":[${item(msg, user)}],"hasMore":false}"""))
        assertTrue(runCatching { signedIn.thread(room, root) }.isFailure)
        take()
        server.enqueue(MockResponse().setBody("""{"root":${item(root, user)},"messages":[],"hasMore":false}"""))
        assertTrue(runCatching { signedIn.thread(room, root) }.isFailure)
        take()
        server.enqueue(MockResponse().setBody("""{"root":${item(root)},"messages":[${item(msg)},${item(msg)}],"hasMore":false}"""))
        assertTrue(runCatching { signedIn.thread(room, root) }.isFailure)
        take()
        // Nothing is requested for invalid IDs or limits.
        assertTrue(runCatching { signedIn.thread(room, "../../auth/login") }.isFailure)
        assertTrue(runCatching { signedIn.thread(room, root, "$msg?x=1") }.isFailure)
        assertTrue(runCatching { signedIn.thread("elsewhere", root) }.isFailure)
        assertTrue(runCatching { signedIn.thread(room, root, limit = 0) }.isFailure)
        assertTrue(runCatching { signedIn.thread(room, root, limit = 101) }.isFailure)
        assertEquals(5, server.requestCount)
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"Invalid thread cursor"}"""))
        assertTrue(invalidCursor(runCatching { signedIn.thread(room, root, msg) }.exceptionOrNull()!!))
        take()
    }

    @Test fun threadRepliesSendThreadOnlyOnlyWhenSet() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"message":$post}"""))
        signedIn.send(room, "Hi!", root, threadOnly = true)
        assertEquals("""{"markdown":"Hi!","replyToId":"$root","threadOnly":true}""", take().body.readUtf8())
        // Also sent to the conversation: no field at all, which every server accepts.
        for (only in listOf(false, keepsInThread(supported = true, alsoSend = true), keepsInThread(false, false))) {
            server.enqueue(MockResponse().setResponseCode(201).setBody("""{"message":$post}"""))
            signedIn.send(room, "Hi!", root, only)
            assertEquals("""{"markdown":"Hi!","replyToId":"$root"}""", take().body.readUtf8())
        }
        // A server before 0.3.0 refuses the unknown field.
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"Invalid request fields"}"""))
        val old = runCatching { signedIn.send(room, "Hi!", root, true) }.exceptionOrNull() as HttpFailure
        assertEquals(400, old.status)
        assertEquals(INVALID_FIELDS, old.error)
        assertTrue(predatesThreadOnly(old, sentThreadOnly = true))
        take()
        // Only a reply can stay in its thread: nothing is sent without a target.
        assertTrue(runCatching { signedIn.send(room, "Hi!", null, true) }.isFailure)
        assertEquals(5, server.requestCount)
    }

    @Test fun errorReasonsAreBoundedJsonStrings() = runBlocking {
        val cases = listOf(
            """{"error":"Thread not found"}""" to "Thread not found",
            """{"error":"${"x".repeat(500)}"}""" to "x".repeat(200),
            // Larger than the bound: never parsed from a truncated body.
            """{"error":"${"y".repeat(5000)}"}""" to null,
            "<html>Bad gateway</html>" to null,
            """{"error":{"nested":true}}""" to null,
            """{"error":42}""" to null,
            """["error"]""" to null,
            "" to null,
        )
        for ((body, expected) in cases) {
            server.enqueue(MockResponse().setResponseCode(404).setBody(body))
            val failure = runCatching { signedIn.me() }.exceptionOrNull() as HttpFailure
            assertEquals(404, failure.status)
            assertEquals(body.take(40), expected, failure.error)
            assertEquals("HTTP 404", failure.message)
            take()
        }
    }

    @Test fun declineAndRingRegistrationBodies() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"message":$post}"""))
        assertEquals(msg, signedIn.decline(msg).id)
        val decline = take()
        assertEquals("POST", decline.method)
        assertEquals(cookie, decline.getHeader("Cookie"))
        assertEquals("/api/messages/$msg/huddle/decline", decline.path)
        // An answer about another message is refused.
        server.enqueue(MockResponse().setBody("""{"message":${post.replace(msg, root)}}"""))
        assertTrue(runCatching { signedIn.decline(msg) }.isFailure)
        take()
        assertTrue(runCatching { signedIn.decline("../conversations") }.isFailure)
        assertEquals(2, server.requestCount)

        // Rings only when asked, which the app does only for servers advertising push.rings.
        // Revocation never carries the field: an older server would refuse the whole body.
        for ((enable, rings, body) in listOf(
            Triple(true, true, """{"platform":"android","token":"device","rings":true}"""),
            Triple(true, false, """{"platform":"android","token":"device"}"""),
            Triple(false, true, """{"platform":"android","token":"device"}"""),
        )) {
            server.enqueue(MockResponse().setBody("""{"ok":true}"""))
            val wanted = PushState(PushMode.LEGACY, "device", rings)
            if (enable) signedIn.registerPush(registrationBody(wanted, null, null))
            else signedIn.unregisterPush(checkNotNull(revocationBody(session.registered(wanted, 1))))
            val request = take()
            assertEquals(if (enable) "PUT" else "DELETE", request.method)
            assertEquals("/api/push/device", request.path)
            assertEquals(body, request.body.readUtf8())
        }
        server.enqueue(MockResponse().setBody("""{"name":"Team","callsEnabled":true,"push":{"ios":false,"android":true,"rings":true}}"""))
        val config = public.workspace()
        assertEquals(PushMode.LEGACY, config.pushMode(relay = null))
        assertTrue(config.callsEnabled && config.rings(pushAvailable = true, config.pushMode(relay = null)))
        assertFalse(config.rings(pushAvailable = false, PushMode.LEGACY))
        assertFalse(config.rings(pushAvailable = true, PushMode.NONE))
        assertNull(take().getHeader("Cookie"))
    }

    @Test fun encryptedPushRegistrationsTravelAsBuilt() = runBlocking {
        // Through the relay (servers from 0.5.0): the sealed registration and the token's hash.
        val key = ContentKey.generate(1)
        val wanted = PushState(PushMode.RELAY, "fcm-token-for-the-relay:APA91b", rings = true, serverKey = base64url(ByteArray(32)))
        val relay = RelayConfig.parse("https://push.example.test", "test:BOF2eEyd1EOX4gD06fF1AaFcVgACfrgC05tEvhsn3ahCXT5gA9S-TqE2REzOQbB9F3m9C23SpjaQE2XhOmZ-eVc")
        val body = registration(wanted, key, BuildConfig.APPLICATION_ID, relay, System.currentTimeMillis())
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        signedIn.registerPush(body)
        val put = take()
        assertEquals("PUT", put.method)
        assertEquals("/api/push/device", put.path)
        assertEquals(cookie, put.getHeader("Cookie"))
        assertEquals(body.toString(), put.body.readUtf8())
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        signedIn.unregisterPush(checkNotNull(revocationBody(session.rotated(key).registered(wanted, 1))))
        val delete = take()
        assertEquals("DELETE", delete.method)
        assertEquals("/api/push/device", delete.path)
        assertEquals("""{"platform":"android","tokenHash":"${sha256Hex(wanted.token)}"}""", delete.body.readUtf8())
    }

    private val grant = """{"token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl","url":"wss://livekit.example.org","room":"omnichat-$room"}"""

    @Test fun joinProtocolRetriesTheAnnouncementAndReportsLeaving() = runBlocking {
        server.enqueue(MockResponse().setBody(grant))
        val connection = signedIn.call(room)
        assertEquals("wss://livekit.example.org", connection.url)
        val call = take()
        assertEquals("POST", call.method)
        assertEquals(cookie, call.getHeader("Cookie"))
        assertEquals("/api/conversations/$room/call", call.path)
        // The control plane hasn't seen the new participant yet: 409, then the notice.
        val notice = post.replace("\"markdown\"", "\"huddle\":true,\"markdown\"")
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"Not connected yet"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"message":$notice}"""))
        val waits = mutableListOf<Long>()
        assertEquals(msg, announce(signedIn, room) { waits += it }?.id)
        assertEquals(listOf(500L), waits)
        repeat(2) { assertEquals("/api/conversations/$room/call/connected", take().path) }
        // 503 twice, then a deleted notice.
        waits.clear()
        server.enqueue(MockResponse().setResponseCode(503))
        server.enqueue(MockResponse().setResponseCode(503))
        server.enqueue(MockResponse().setBody("""{"ok":true,"message":null}"""))
        assertNull(announce(signedIn, room) { waits += it })
        assertEquals(listOf(500L, 1_500L), waits)
        repeat(3) { take() }
        // Other refusals stop at once; three refusals give up.
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"Forbidden"}"""))
        assertEquals(403, (runCatching { announce(signedIn, room) {} }.exceptionOrNull() as HttpFailure).status)
        take()
        repeat(3) { server.enqueue(MockResponse().setResponseCode(409)) }
        assertEquals(409, (runCatching { announce(signedIn, room) {} }.exceptionOrNull() as HttpFailure).status)
        repeat(3) { take() }
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        signedIn.left(room)
        val left = take()
        assertEquals("POST", left.method)
        assertEquals("/api/conversations/$room/call/left", left.path)
        assertEquals(11, server.requestCount)
    }

    @Test fun callGrantsMustUseTlsAndStayInTheirConversation() = runBlocking {
        for (bad in listOf(grant.replace("wss://", "ws://"), grant.replace("wss://", "https://"),
            grant.replace("eyJ", "e y"), """{"token":"x","url":"wss://a.test"}""")) {
            server.enqueue(MockResponse().setBody(bad))
            assertTrue(bad, runCatching { signedIn.call(room) }.isFailure)
            take()
        }
        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"error":"Calls are not configured"}"""))
        val off = runCatching { signedIn.call(room) }.exceptionOrNull()!!
        assertEquals("Calls are not configured on this server yet.", callError(off))
        take()
        // A notice from another conversation is refused.
        server.enqueue(MockResponse().setBody("""{"ok":true,"message":${post.replace(room, user)}}"""))
        assertTrue(runCatching { signedIn.connected(room) }.isFailure)
        take()
        assertTrue(runCatching { signedIn.call("../../auth/login") }.isFailure)
        assertTrue(runCatching { signedIn.left("x") }.isFailure)
        assertEquals(6, server.requestCount)
    }

    @Test fun ringChecksFetchTheNoticeOnEveryCheckAndTheRestOnce() = runBlocking<Unit> {
        val caller = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
        val started = Instant.parse("2026-12-14T10:00:00Z")
        val author = """{"id":"$caller","name":"Old name","email":"c@example.org"}"""
        fun notice(ended: String = "null", declined: String = "") = """{"root":{"id":"$msg","conversationId":"$room","author":$author,
            "markdown":"Started a huddle","createdAt":"$started","huddle":true,"huddleState":{"startedAt":"$started",
            "endedAt":$ended,"participantIds":["$caller"],"activeIds":["$caller"],"declinedIds":[$declined]}},"messages":[],"hasMore":false}"""
        var thread = MockResponse().setBody(notice())
        val dm = """{"id":"$room","kind":"dm","name":"","description":"","private":true,"memberIds":["$user","$caller"],"joined":true}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/messages/$msg/thread?limit=1" -> thread
                "/api/conversations" -> MockResponse().setBody("""{"conversations":[$dm]}""")
                "/api/users" -> MockResponse().setBody("""{"users":[$person,{"id":"$caller","name":"Caller","email":"c@example.org"}]}""")
                else -> MockResponse().setResponseCode(500)
            }
        }
        suspend fun check(known: RingCheck?, seconds: Long = 5, ringing: Long = 1_000) =
            checkRing(signedIn, room, msg, user, known, { started.plusSeconds(seconds) }, { ringing })
        val first = check(null)
        assertNull(first.end)
        assertEquals("Caller", ringCaller(first.notice, first.room, first.people, user))
        assertEquals(3, server.requestCount)
        // Later checks fetch only the notice.
        assertNull(check(first).end)
        assertEquals(4, server.requestCount)
        assertEquals(RingEnd.UNANSWERED, check(first, ringing = RING_MS).end)
        assertEquals(RingEnd.STALE, check(first, seconds = 60).end)
        thread = MockResponse().setBody(notice(declined = "\"$user\""))
        assertEquals(RingEnd.DECLINED, check(first).end)
        thread = MockResponse().setBody(notice(ended = "\"${started.plusSeconds(4)}\""))
        assertEquals(RingEnd.ENDED, check(first).end)
        // Gone, not visible to this account, or in another conversation than the push said.
        for (status in listOf(401, 403, 404)) {
            thread = MockResponse().setResponseCode(status)
            assertEquals(RingEnd.GONE, check(first).end)
        }
        thread = MockResponse().setBody(notice().replace("\"conversationId\":\"$room\"", "\"conversationId\":\"$user\""))
        assertEquals(RingEnd.GONE, check(first).end)
        // Unknown: keep ringing until the next check or the time limit decides.
        thread = MockResponse().setResponseCode(503)
        assertTrue(runCatching { check(first) }.isFailure)
        // Only direct messages this account belongs to ring.
        thread = MockResponse().setBody(notice())
        assertEquals(RingEnd.NOT_DIRECT, check(RingCheck(null, null, null, emptyMap())).end)
    }
}
