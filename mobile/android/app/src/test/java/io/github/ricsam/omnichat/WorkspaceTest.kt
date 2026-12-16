package io.github.ricsam.omnichat

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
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
import java.util.concurrent.TimeUnit

// Workspaces (servers after 0.5.0): the switcher's state and badges, the inbox of one workspace,
// requests that name the workspace, read-only channels, and servers from before workspaces.
class WorkspaceTest {
    private val me = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val ann = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
    private val bo = "9a3f0d4e-2b71-4c58-8e6a-0f1d2c3b4a59"
    private val acme = "0b6c2f5e-7a1d-4e93-b8c4-5d6e7f8a9b01"
    private val labs = "1c7d3a6f-8b2e-4fa4-a9d5-6e7f8091ac12"
    private val open = "2d8e4b7a-9c3f-4ab5-bae6-7f8091a2bd23"
    private val general = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val random = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val research = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val old = "3e9f5c8b-ad40-4bc6-8bf7-8091a2b3ce34"
    private val dm = "4fa06d9c-be51-4cd7-9c08-91a2b3c4df45"
    private val json = Json { ignoreUnknownKeys = true }

    private fun workspace(id: String, name: String, role: String? = "member", creation: String = "members") =
        Workspace(id, name, role = role, channelCreation = creation)

    private val mine = listOf(workspace(acme, "Acme"), workspace(labs, "Acme Labs", role = "admin"))
    private val list = WorkspaceList(mine, listOf(workspace(open, "Open Source", role = null)))
    private val person = Person(me, "Pat", "pat@example.test")

    private fun room(
        id: String,
        workspace: String?,
        kind: String = "channel",
        joined: Boolean = true,
        unread: Int = 0,
        mentions: Int = 0,
        muted: Boolean = false,
        archived: Boolean = false,
    ) = Conversation(id, kind, "room", "", false, listOf(me), joined, unreadCount = unread, mentionCount = mentions,
        muted = muted, workspaceId = workspace, archived = archived)

    // A fake of the app's plain preferences.
    private class Memory : WorkspaceMemory {
        val saved = mutableMapOf<String, String>()
        override fun recall(account: String) = saved[account]
        override fun remember(account: String, workspaceId: String) { saved[account] = workspaceId }
    }

    @Test fun conversationsDecodeWithAndWithoutTheWorkspaceFields() {
        // Omnichat 0.5.0 and earlier: none of the new fields.
        val before = json.decodeFromString<Conversation>(
            """{"id":"$general","kind":"channel","name":"general","description":"","private":false,"memberIds":["$me"],"joined":true}""")
        assertNull(before.workspaceId ?: before.topic ?: before.posting ?: before.archivedAt ?: before.createdBy)
        assertEquals(emptyList<String>(), before.managerIds)
        assertFalse(before.archived || before.defaultChannel)
        val after = json.decodeFromString<Conversation>(
            """{"id":"$general","kind":"channel","workspaceId":"$acme","name":"general","topic":"Company news",
            "description":"","private":false,"memberIds":["$ann","$me"],"managerIds":["$ann"],"joined":true,
            "unreadCount":1,"mentionCount":0,"muted":false,"archived":true,"archivedAt":"2026-12-01T10:00:00.000Z",
            "defaultChannel":false,"posting":"managers","createdBy":"$ann","createdAt":"2026-01-01T00:00:00.000Z"}""")
        assertEquals(acme, after.workspaceId)
        assertEquals("Company news", after.topic)
        assertEquals(listOf(ann), after.managerIds)
        assertTrue(after.archived)
        assertEquals("2026-12-01T10:00:00.000Z", after.archivedAt)
        assertEquals(POSTING_MANAGERS, after.posting)
        assertEquals(ann, after.createdBy)
        // Directory entries: the server role, and the person's role in each workspace I share.
        val user = json.decodeFromString<Person>(
            """{"id":"$ann","email":"ann@example.test","name":"Ann","role":"admin","disabled":false,
            "createdAt":"2026-01-01T00:00:00.000Z","workspaces":{"$acme":"owner","$labs":"guest"}}""")
        assertTrue(user.serverAdmin)
        assertEquals(mapOf(acme to "owner", labs to "guest"), user.workspaces)
        val plain = json.decodeFromString<Person>("""{"id":"$ann","email":"ann@example.test","name":"Ann"}""")
        assertFalse(plain.serverAdmin)
        assertEquals(emptyMap<String, String>(), plain.workspaces)
    }

    @Test fun workspacesDecode() {
        val decoded = json.decodeFromString<WorkspaceList>(
            """{"workspaces":[{"id":"$acme","name":"Acme","description":"","primaryOwnerId":"$ann","joinMode":"invite",
            "channelCreation":"admins","channelArchiving":"members","defaultForNewAccounts":true,"memberCount":12,
            "role":"guest","createdAt":"2026-01-01T00:00:00.000Z"}],
            "joinable":[{"id":"$open","name":"Open Source","description":"For everyone","primaryOwnerId":null,
            "joinMode":"open","channelCreation":"members","channelArchiving":"members","defaultForNewAccounts":false,
            "memberCount":3,"role":null,"createdAt":"2026-01-02T00:00:00.000Z"}]}""")
        val acmeWorkspace = decoded.workspaces.single()
        assertEquals("Acme", acmeWorkspace.name)
        assertEquals(GUEST, acmeWorkspace.role)
        assertEquals("admins", acmeWorkspace.channelCreation)
        assertEquals(12, acmeWorkspace.memberCount)
        assertNull(decoded.joinable.single().role)
        assertEquals("For everyone", decoded.joinable.single().description)
    }

    @Test fun selectionRemembersEachAccountsWorkspaceAndFallsBackToTheFirst() {
        val memory = Memory()
        val selection = WorkspaceSelection(memory, "https://chat.example.test", me)
        assertNull(selection.state)
        // At first the first workspace shows, and is remembered.
        selection.update(list)
        assertEquals(acme, selection.state?.current?.id)
        assertTrue(selection.state!!.switcher)
        selection.show(labs)
        assertEquals(labs, selection.state?.current?.id)
        assertEquals(ADMIN, selection.state?.role(labs))
        // Only my workspaces show; one to join doesn't.
        selection.show(open)
        assertEquals(labs, selection.state?.current?.id)
        // A new sign-in of the same account starts where it was.
        val again = WorkspaceSelection(memory, "https://chat.example.test", me)
        again.update(list)
        assertEquals(labs, again.state?.current?.id)
        // Another account, or the same account ID on another server, has its own.
        val other = WorkspaceSelection(memory, "https://chat.example.test", ann)
        other.update(list)
        assertEquals(acme, other.state?.current?.id)
        val elsewhere = WorkspaceSelection(memory, "https://other.example.test", me)
        elsewhere.update(list)
        assertEquals(acme, elsewhere.state?.current?.id)
        assertEquals(3, memory.saved.size)
        // The preferences don't name the server or the account.
        assertTrue(memory.saved.keys.none { "example" in it || me in it })
        assertEquals(workspaceAccount("https://chat.example.test", me), memory.saved.keys.first())
        // Removed from the shown workspace: the first shows, and is remembered.
        again.update(list.copy(workspaces = mine.take(1)))
        assertEquals(acme, again.state?.current?.id)
        assertEquals(acme, memory.recall(workspaceAccount("https://chat.example.test", me)))
        // The list keeps the shown workspace current, such as a new name or role.
        again.update(list.copy(workspaces = listOf(mine[0].copy(name = "Acme Inc", role = OWNER))))
        assertEquals("Acme Inc", again.state?.current?.name)
        assertEquals(OWNER, again.state?.role(acme))
        // One workspace and nothing to join: no switcher.
        assertFalse(WorkspaceState.of(WorkspaceList(mine.take(1)), null).switcher)
        assertTrue(WorkspaceState.of(WorkspaceList(emptyList(), list.joinable), null).switcher)
    }

    @Test fun openingAnotherWorkspacesConversationShowsItsWorkspace() {
        val memory = Memory()
        val selection = WorkspaceSelection(memory, "https://chat.example.test", me)
        selection.update(list)
        val rooms = listOf(room(general, acme), room(research, labs), room(dm, labs, kind = "dm"))
        assertEquals(listOf(general), inbox(rooms, selection.state).map { it.id })
        selection.open(room(research, labs))
        assertEquals(labs, selection.state?.current?.id)
        assertEquals(listOf(research, dm), inbox(rooms, selection.state).map { it.id })
        // A notification tapped before the first list: the conversation's workspace waits for it.
        val cold = WorkspaceSelection(memory, "https://chat.example.test", ann)
        cold.open(room(research, labs))
        assertNull(cold.state)
        cold.update(list)
        assertEquals(labs, cold.state?.current?.id)
        // Conversations from servers before workspaces change nothing.
        cold.open(room(general, null))
        assertEquals(labs, cold.state?.current?.id)
    }

    @Test fun theInboxShowsOneWorkspaceWithoutArchivedChannels() {
        val rooms = listOf(
            room(general, acme),
            room(random, acme, joined = false),
            room(old, acme, archived = true),
            room(dm, acme, kind = "dm"),
            room(research, labs),
        )
        val shown = WorkspaceState.of(list, acme)
        assertEquals(listOf(general, random, dm), inbox(rooms, shown).map { it.id })
        assertEquals(listOf(research), inbox(rooms, shown.showing(labs)).map { it.id })
        // In no workspace at all: nothing.
        assertEquals(emptyList<Conversation>(), inbox(rooms, WorkspaceState.of(WorkspaceList(emptyList(), list.joinable), null)))
        // Servers before workspaces: every conversation, as before.
        val legacy = listOf(room(general, null), room(random, null, joined = false), room(dm, null, kind = "dm"))
        assertEquals(legacy, inbox(legacy, null))
    }

    @Test fun badgesCountMentionsAndUnmutedUnreadInJoinedUnarchivedConversations() {
        val rooms = listOf(
            room(general, labs, unread = 3, mentions = 1),
            room(random, labs, unread = 5, mentions = 2, muted = true),
            room(old, labs, unread = 4, mentions = 7, archived = true),
            room(research, labs, joined = false, unread = 9, mentions = 9),
            room(dm, acme, kind = "dm", unread = 1, mentions = 1),
        )
        assertEquals(WorkspaceBadge(mentions = 3, unread = true), workspaceBadge(rooms, labs))
        // Muted conversations count their mentions, never a dot.
        val quiet = listOf(room(random, labs, unread = 5, muted = true), room(general, labs))
        assertEquals(WorkspaceBadge(mentions = 0, unread = false), workspaceBadge(quiet, labs))
        assertEquals(WorkspaceBadge(mentions = 0, unread = true), workspaceBadge(listOf(room(general, labs, unread = 2)), labs))
        assertEquals(WorkspaceBadge(mentions = 0, unread = false), workspaceBadge(rooms, open))
        assertEquals("1 mention", mentions(1))
        assertEquals("4 mentions", mentions(4))
        assertEquals("1 member", members(1))
        assertEquals("3 members", members(3))
    }

    @Test fun dmPickersListMembersOfTheShownWorkspaceYourselfFirst() {
        val people = listOf(
            Person(bo, "bo", "bo@example.test", workspaces = mapOf(acme to "member")),
            Person(ann, "Ann", "ann@example.test", workspaces = mapOf(acme to "guest", labs to "member")),
            Person(me, "Pat", "pat@example.test", workspaces = mapOf(acme to "member", labs to "admin")),
            Person(dm, "Cy", "cy@example.test", workspaces = mapOf(labs to "member")),
        )
        val shown = WorkspaceState.of(list, acme)
        assertEquals(listOf(me, ann, bo), teammates(people, me, shown).map { it.id })
        assertEquals(listOf(me, ann, dm), teammates(people, me, shown.showing(labs)).map { it.id })
        assertEquals("Pat (you)", personLabel(people[2], me))
        assertEquals("Ann", personLabel(people[1], me))
        // Matching by name, "(you)" included, or email.
        assertEquals(listOf(me), teammates(people, me, shown, "(you)").map { it.id })
        assertEquals(listOf(bo), teammates(people, me, shown, "BO@").map { it.id })
        // No workspace: nobody. Servers before workspaces: everyone.
        assertEquals(emptyList<Person>(), teammates(people, me, WorkspaceState.of(WorkspaceList(), null)))
        val legacy = people.map { it.copy(workspaces = emptyMap()) }
        assertEquals(listOf(me, ann, bo, dm), teammates(legacy, me, null).map { it.id })
    }

    @Test fun channelCreationFollowsTheWorkspacesSetting() {
        fun can(role: String?, creation: String = "members", admin: Boolean = false) = canCreateChannel(
            WorkspaceState.of(WorkspaceList(listOf(workspace(acme, "Acme", role, creation))), acme),
            person.copy(role = if (admin) "admin" else "member"))
        assertTrue(can("member"))
        assertFalse(can("member", "admins"))
        assertTrue(can(OWNER, "admins"))
        assertTrue(can(ADMIN, "admins"))
        assertFalse(can(GUEST))
        assertTrue(can("member", "admins", admin = true))
        // Without a workspace, nowhere to create it; servers before workspaces let everyone.
        assertFalse(canCreateChannel(WorkspaceState.of(WorkspaceList(), null), person))
        assertTrue(canCreateChannel(null, person))
    }

    @Test fun postingRightsAndArchivedChannels() {
        val channel = room(general, acme).copy(name = "announcements", managerIds = listOf(ann), posting = POSTING_MANAGERS)
        assertFalse(canPost(channel, "member", person))
        assertTrue(canPost(channel, "member", person.copy(id = ann)))
        assertTrue(canPost(channel, OWNER, person))
        assertTrue(canPost(channel, ADMIN, person))
        assertFalse(canPost(channel, GUEST, person))
        assertTrue(canPost(channel, "member", person.copy(role = "admin")))
        assertEquals("Only channel managers, owners and admins can post in #announcements. You can still reply in threads.",
            composerNote(channel, "member", person))
        assertNull(composerNote(channel, OWNER, person))
        // Everyone posts where posting is open, in DMs and on servers before workspaces.
        assertTrue(canPost(channel.copy(posting = "everyone"), "member", person))
        assertTrue(canPost(channel.copy(posting = null), null, person))
        assertTrue(canPost(room(dm, acme, kind = "dm").copy(posting = POSTING_MANAGERS), GUEST, person))
        // Archived channels are read-only for everyone, owners and managers included.
        val archived = channel.copy(archived = true, posting = "everyone")
        assertFalse(canPost(archived, OWNER, person.copy(id = ann, role = "admin")))
        assertEquals("This channel is archived. Its history is read-only.", composerNote(archived, OWNER, person))
        assertEquals(ARCHIVED_NOTE, composerNote(archived.copy(posting = POSTING_MANAGERS), "member", person))
        // No way into a huddle there, only out of one this phone is in.
        val live = HuddleState("2026-12-14T10:00:00Z")
        val actions = callActions(live, callsEnabled = true, here = false, archived = true)
        assertFalse(actions.join || actions.leave || actions.browser)
        val inIt = callActions(live, callsEnabled = true, here = true, archived = true)
        assertTrue(inIt.leave)
        assertFalse(inIt.join || inIt.browser)
        val usual = callActions(live, callsEnabled = true, here = false)
        assertTrue(usual.join && usual.browser)
    }

    @Test fun channelNamesAreTypedAsSlackTakesThem() {
        assertEquals("team-updates", channelNameInput("Team updates"))
        assertEquals("--a-b-", channelNameInput("  a\tb "))
        assertEquals("q4-plans_2027", channelNameInput("Q4 plans_2027!?"))
        assertEquals("café-日本-", channelNameInput("Café 日本 🎉"))
        assertEquals("a-b", channelNameInput("a\u00a0b"))
        assertEquals("a".repeat(80), channelNameInput("A".repeat(100)))
        // At most 80 characters, counted as people see them.
        val deseret = "\uD801\uDC28"
        assertEquals("a".repeat(79) + deseret, channelNameInput("a".repeat(79) + deseret + deseret))
        assertEquals("", channelNameInput("#!?"))
    }

    @Test fun serverReasonsExplainRefusals() {
        assertEquals("This channel is archived", serverReason(HttpFailure(403, "This channel is archived")))
        assertEquals("A channel named general already exists", serverReason(HttpFailure(409, "A channel named general already exists")))
        assertEquals("Channel names need a letter or number", serverReason(HttpFailure(400, "Channel names need a letter or number")))
        assertNull(serverReason(HttpFailure(403)))
        assertNull(serverReason(HttpFailure(403, " ")))
        assertNull(serverReason(HttpFailure(404, "Not found")))
        assertNull(serverReason(HttpFailure(500, "Internal error")))
        assertNull(serverReason(IllegalStateException("This channel is archived")))
        // Joining a huddle too.
        assertEquals("This channel is archived", callError(HttpFailure(403, "This channel is archived")))
        assertEquals("Unable to join this huddle.", callError(HttpFailure(403)))
    }
}

// The workspace requests against a local HTTPS server, like ApiTest.
class WorkspaceApiTest {
    private val me = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val ann = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
    private val acme = "0b6c2f5e-7a1d-4e93-b8c4-5d6e7f8a9b01"
    private val labs = "1c7d3a6f-8b2e-4fa4-a9d5-6e7f8091ac12"
    private val open = "2d8e4b7a-9c3f-4ab5-bae6-7f8091a2bd23"
    private val general = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val research = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val dm = "4fa06d9c-be51-4cd7-9c08-91a2b3c4df45"
    private val cookie = "__Host-omnichat_session=${"x".repeat(43)}"
    private val server = MockWebServer()
    private lateinit var http: OkHttpClient
    private lateinit var origin: Origin
    private lateinit var client: Api

    @Before fun start() {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val host = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        server.useHttps(host.sslSocketFactory(), false)
        server.start()
        http = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
        origin = Origin.parse("https://localhost:${server.port}")!!
        client = Api(origin, Session(origin.value, me, "x".repeat(43), Long.MAX_VALUE), http)
    }

    @After fun close() { server.shutdown() }

    private fun take(): RecordedRequest = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).also {
        assertEquals(origin.value, it.getHeader("Origin"))
        assertEquals(cookie, it.getHeader("Cookie"))
    }

    private fun workspace(id: String, name: String, role: String?) =
        """{"id":"$id","name":"$name","description":"","primaryOwnerId":null,"joinMode":"open","channelCreation":"members",
        "channelArchiving":"members","defaultForNewAccounts":false,"memberCount":2,"role":${role?.let { "\"$it\"" }},
        "createdAt":"2026-01-01T00:00:00.000Z"}"""

    private fun conversation(id: String, workspace: String?, kind: String = "channel", members: String = "\"$me\"") =
        """{"id":"$id","kind":"$kind",${workspace?.let { "\"workspaceId\":\"$it\"," } ?: ""}"name":"${if (kind == "dm") "" else "room"}",
        "description":"","private":${kind == "dm"},"memberIds":[$members],"joined":true}"""

    @Test fun listsWorkspacesAndJoinsOne() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"workspaces":[${workspace(acme, "Acme", "member")},${workspace(labs, "Labs", "admin")}],
            "joinable":[${workspace(open, "Open", null)},${workspace(acme, "Acme", null)}]}"""))
        val list = checkNotNull(client.workspaces())
        val request = take()
        assertEquals("GET", request.method)
        assertEquals("/api/workspaces", request.path)
        assertEquals(listOf(acme, labs), list.workspaces.map { it.id })
        // Never offered to join a workspace I'm already in.
        assertEquals(listOf(open), list.joinable.map { it.id })
        server.enqueue(MockResponse().setBody("""{"workspace":${workspace(open, "Open", "member")}}"""))
        assertEquals("member", client.joinWorkspace(open).role)
        val join = take()
        assertEquals("POST", join.method)
        assertEquals("/api/workspaces/$open/join", join.path)
        // An answer about another workspace, invalid IDs and malformed lists are refused.
        server.enqueue(MockResponse().setBody("""{"workspace":${workspace(labs, "Labs", "member")}}"""))
        assertTrue(runCatching { client.joinWorkspace(open) }.isFailure)
        take()
        assertTrue(runCatching { client.joinWorkspace("../../auth/logout") }.isFailure)
        server.enqueue(MockResponse().setBody("""{"workspaces":[${workspace("../x", "X", "member")}],"joinable":[]}"""))
        assertTrue(runCatching { client.workspaces() }.isFailure)
        take()
        assertEquals(4, server.requestCount)
    }

    @Test fun serversBeforeWorkspacesAnswer404AndGetNoWorkspaceFields() = runBlocking {
        // Omnichat 0.5.0 answers unknown API routes with 404.
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"API route not found"}"""))
        assertNull(client.workspaces())
        take()
        // Other failures are failures, not an older server.
        for (status in listOf(500, 403)) {
            server.enqueue(MockResponse().setResponseCode(status))
            assertEquals(status, (runCatching { client.workspaces() }.exceptionOrNull() as HttpFailure).status)
            take()
        }
        // Without a workspace, requests carry no workspace field, which older servers would refuse.
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"conversation":${conversation(general, null)}}"""))
        client.createChannel(" Team updates ")
        assertEquals("""{"name":"Team updates"}""", take().body.readUtf8())
        server.enqueue(MockResponse().setBody("""{"conversation":${conversation(dm, null, "dm", "\"$me\",\"$ann\"")}}"""))
        client.dm(ann)
        assertEquals("""{"userIds":["$ann"]}""", take().body.readUtf8())
        // Such a server's conversations have no workspace: every one is in the inbox.
        val selection = WorkspaceSelection(object : WorkspaceMemory {
            override fun recall(account: String): String? = null
            override fun remember(account: String, workspaceId: String) = fail("nothing to remember")
        }, origin.value, me)
        selection.update(null)
        assertNull(selection.state)
        server.enqueue(MockResponse().setBody("""{"conversations":[${conversation(general, null)},${conversation(dm, null, "dm")}]}"""))
        val rooms = client.conversations()
        take()
        assertEquals(rooms, inbox(rooms, selection.state))
        rooms.forEach(selection::open)
        assertNull(selection.state)
    }

    @Test fun newChannelsAndDirectMessagesNameTheWorkspaceShown() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"conversation":${conversation(general, labs)}}"""))
        assertEquals(labs, client.createChannel("team-updates", labs).workspaceId)
        val create = take()
        assertEquals("POST", create.method)
        assertEquals("/api/conversations", create.path)
        assertEquals("""{"name":"team-updates","workspaceId":"$labs"}""", create.body.readUtf8())
        server.enqueue(MockResponse().setBody("""{"conversation":${conversation(dm, labs, "dm", "\"$me\",\"$ann\"")}}"""))
        assertEquals(dm, client.dm(ann, labs).id)
        val direct = take()
        assertEquals("/api/dms", direct.path)
        assertEquals("""{"userIds":["$ann"],"workspaceId":"$labs"}""", direct.body.readUtf8())
        // A note to self in that workspace.
        server.enqueue(MockResponse().setBody("""{"conversation":${conversation(dm, labs, "dm")}}"""))
        assertTrue(client.dm(me, labs).isSelf(me))
        assertEquals("""{"userIds":["$me"],"workspaceId":"$labs"}""", take().body.readUtf8())
        // A conversation the server put in another workspace is refused.
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"conversation":${conversation(general, acme)}}"""))
        assertTrue(runCatching { client.createChannel("team-updates", labs) }.isFailure)
        take()
        // The server explains its refusals: a name in use, no right to create channels.
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"A channel named team-updates already exists"}"""))
        val taken = runCatching { client.createChannel("team-updates", labs) }.exceptionOrNull()!!
        assertEquals("A channel named team-updates already exists", serverReason(taken))
        take()
        assertTrue(runCatching { client.createChannel("x", "../$labs") }.isFailure)
        assertEquals(5, server.requestCount)
    }

    @Test fun aTappedConversationInAnotherWorkspaceSwitchesThere() = runBlocking<Unit> {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/workspaces" -> MockResponse().setBody(
                    """{"workspaces":[${workspace(acme, "Acme", "member")},${workspace(labs, "Labs", "member")}],"joinable":[]}""")
                "/api/conversations" -> MockResponse().setBody(
                    """{"conversations":[${conversation(general, acme)},${conversation(research, labs)}]}""")
                else -> MockResponse().setResponseCode(500)
            }
        }
        val memory = object : WorkspaceMemory {
            var saved: String? = acme
            override fun recall(account: String) = saved
            override fun remember(account: String, workspaceId: String) { saved = workspaceId }
        }
        val selection = WorkspaceSelection(memory, origin.value, me)
        selection.update(client.workspaces())
        val rooms = client.conversations()
        assertEquals(listOf(general), inbox(rooms, selection.state).map { it.id })
        // A notification names the research channel in Labs: open it there.
        selection.open(rooms.single { it.id == research })
        assertEquals("Labs", selection.state?.current?.name)
        assertEquals(labs, memory.saved)
        assertEquals(listOf(research), inbox(rooms, selection.state).map { it.id })
    }
}
