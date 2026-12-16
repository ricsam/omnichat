import XCTest
@testable import Omnichat

/// The workspace switcher against a server with workspaces (0.7.0), and the same app against servers
/// before them. Alex owns Acme, is a member of Globex and may join Initech.
@MainActor
final class WorkspaceTests: XCTestCase {
    private let acme = "5d0e7c3a-1f2b-4c6d-8e9f-0a1b2c3d4e5f"
    private let globex = "6e1f8d4b-2a3c-4d7e-9f0a-1b2c3d4e5f60"
    private let initech = "7f2a9e5c-3b4d-4e8f-a01b-2c3d4e5f6071"
    private let samID = "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d"
    // Acme's conversations.
    private let general = "a1000000-0000-4000-8000-000000000001"
    private let oldProject = "a1000000-0000-4000-8000-000000000002"
    private let random = "a1000000-0000-4000-8000-000000000003"
    private let olderProject = "a1000000-0000-4000-8000-000000000004"
    private let jamieDM = "a1000000-0000-4000-8000-000000000005"
    private let announcements = "a1000000-0000-4000-8000-000000000006"
    // Globex's.
    private let design = "b2000000-0000-4000-8000-000000000001"
    private let chatter = "b2000000-0000-4000-8000-000000000002"
    private let legacy = "b2000000-0000-4000-8000-000000000003"
    private let news = "b2000000-0000-4000-8000-000000000004"

    private var keychain: Keychain!
    private var suite = ""
    private var preferences: UserDefaults!

    override func setUp() async throws {
        StubServer.reset()
        keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        suite = "org.omnichat.tests.preferences.\(UUID().uuidString)"
        preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    }

    override func tearDown() async throws {
        try? keychain.clear()
        preferences.removePersistentDomain(forName: suite)
        StubServer.reset()
    }

    // MARK: Fixtures

    private func account() -> Account {
        Account(keychain: keychain, pushKeychain: PushKeychain(service: "org.omnichat.tests.push.\(UUID().uuidString)"),
                preferences: preferences) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
    }

    private func signedIn() async throws -> (Account, Workspace) {
        let client = account()
        await client.restore()
        await client.connect(StubServer.origin)
        await client.login(email: "alex@example.invalid", password: "example")
        let space = try XCTUnwrap(client.workspace, client.error ?? "Login failed")
        await space.sync(directory: true)
        return (client, space)
    }

    private func quoted(_ value: String?) -> String { value.map { "\"\($0)\"" } ?? "null" }
    private func list(_ ids: [String]) -> String { "[" + ids.map(quoted).joined(separator: ",") + "]" }

    private func team(_ id: String, _ name: String, role: String?, channelCreation: String = "members",
                      primaryOwner: String? = nil) -> String {
        #"{"id":"\#(id)","name":"\#(name)","description":"\#(name)'s workspace","primaryOwnerId":\#(quoted(primaryOwner)),"joinMode":"open","channelCreation":"\#(channelCreation)","channelArchiving":"members","defaultForNewAccounts":false,"memberCount":3,"role":\#(quoted(role)),"createdAt":"2026-12-01T10:00:00.000Z"}"#
    }

    private func teams(_ mine: [String], joinable: [String] = []) -> String {
        #"{"workspaces":[\#(mine.joined(separator: ","))],"joinable":[\#(joinable.joined(separator: ","))]}"#
    }

    private var acmeTeam: String { team(acme, "Acme", role: "owner", primaryOwner: StubServer.id) }
    private var globexTeam: String { team(globex, "Globex", role: "member", channelCreation: "admins") }
    private var initechTeam: String { team(initech, "Initech", role: nil) }

    private func room(_ id: String, in workspace: String, name: String = "", kind: String = "channel",
                      joined: Bool = true, unread: Int = 0, mentions: Int = 0, muted: Bool = false,
                      archived: Bool = false, posting: String = "everyone", managers: [String] = [],
                      members: [String]? = nil, topic: String = "") -> String {
        #"{"id":"\#(id)","kind":"\#(kind)","workspaceId":"\#(workspace)","name":"\#(name)","topic":"\#(topic)","description":"","private":\#(kind == "dm"),"memberIds":\#(list(members ?? [StubServer.id])),"managerIds":\#(list(managers)),"joined":\#(joined),"unreadCount":\#(unread),"mentionCount":\#(mentions),"muted":\#(muted),"archived":\#(archived),"archivedAt":\#(archived ? "\"2026-12-10T10:00:00.000Z\"" : "null"),"defaultChannel":false,"posting":"\#(posting)","createdBy":null,"createdAt":"2026-12-01T10:00:00.000Z"}"#
    }

    private func inbox(_ rooms: [String]) -> String { #"{"conversations":[\#(rooms.joined(separator: ","))]}"# }

    private var acmeRooms: [String] {
        [room(general, in: acme, name: "general", unread: 2, topic: "Company news"),
         room(oldProject, in: acme, name: "old-project", archived: true),
         room(random, in: acme, name: "random", joined: false),
         room(olderProject, in: acme, name: "older-project", joined: false, archived: true),
         room(jamieDM, in: acme, kind: "dm", members: [StubServer.id, StubServer.jamieID]),
         room(announcements, in: acme, name: "announcements", posting: "managers")]
    }

    private var globexRooms: [String] {
        [room(design, in: globex, name: "design", unread: 3, mentions: 2),
         room(chatter, in: globex, name: "chatter", unread: 5, mentions: 1, muted: true),
         room(legacy, in: globex, name: "legacy", unread: 4, mentions: 4, archived: true),
         room(news, in: globex, name: "news", posting: "managers")]
    }

    private func directory(alexRole: String = "member") -> String {
        #"{"users":[{"id":"\#(StubServer.id)","name":"Alex","email":"alex@example.invalid","role":"\#(alexRole)","workspaces":{"\#(acme)":"owner","\#(globex)":"member"}},{"id":"\#(StubServer.jamieID)","name":"Jamie Chen","email":"jamie@example.invalid","role":"member","workspaces":{"\#(acme)":"member"}},{"id":"\#(samID)","name":"Sam Lee","email":"sam@example.invalid","role":"member","workspaces":{"\#(globex)":"member"}}]}"#
    }

    /// A server with workspaces.
    private func serveWorkspaces() {
        StubServer.workspaces { $0 = teams([acmeTeam, globexTeam], joinable: [initechTeam]) }
        StubServer.conversations { $0 = inbox(acmeRooms + globexRooms) }
        StubServer.users { $0 = directory() }
    }

    private var key: String { Workspace.preferenceKey(origin: StubServer.origin, userID: StubServer.id) }

    /// The query items of the last request to `path`.
    private func query(_ path: String) -> [String: String] {
        guard let url = StubServer.urls.current.last(where: { $0.path == path }),
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return [:] }
        return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
    }

    private func workspaceRequests() -> Int { StubServer.requests.current.filter { $0 == "GET /api/workspaces" }.count }

    // MARK: Tests

    func testDecodesConversationsPeopleAndWorkspacesWithAndWithoutTheNewFields() throws {
        let decoder = JSONDecoder()
        let older = try decoder.decode(Conversation.self, from: Data(
            #"{"id":"\#(general)","kind":"channel","name":"general","description":"","private":false,"joined":true,"memberIds":[]}"#.utf8))
        XCTAssertNil(older.workspaceId)
        XCTAssertNil(older.topic)
        XCTAssertNil(older.posting)
        XCTAssertNil(older.managerIds)
        XCTAssertFalse(older.isArchived)
        let newer = try decoder.decode(Conversation.self, from: Data(
            room(news, in: globex, name: "news", archived: true, posting: "managers", managers: [samID],
                 topic: "Launch dates").utf8))
        XCTAssertEqual(newer.workspaceId, globex)
        XCTAssertEqual(newer.topic, "Launch dates")
        XCTAssertEqual(newer.posting, "managers")
        XCTAssertEqual(newer.managerIds, [samID])
        XCTAssertTrue(newer.isArchived)
        XCTAssertEqual(newer.archivedAt, "2026-12-10T10:00:00.000Z")
        XCTAssertEqual(newer.defaultChannel, false)
        let person = try decoder.decode(Directory.self, from: Data(directory(alexRole: "admin").utf8)).users[0]
        XCTAssertEqual(person.role, "admin")
        XCTAssertEqual(person.workspaces, [acme: "owner", globex: "member"])
        let author = try decoder.decode(User.self, from: Data(StubServer.user.utf8))
        XCTAssertNil(author.role)
        XCTAssertNil(author.workspaces)
        let listed = try decoder.decode(TeamList.self, from: Data(#"{"workspaces":[\#(acmeTeam)]}"#.utf8))
        XCTAssertNil(listed.joinable)
        XCTAssertEqual(listed.workspaces.first?.channelCreation, "members")
        XCTAssertEqual(listed.workspaces.first?.roleLabel(for: StubServer.id), "Primary owner")
        XCTAssertEqual(listed.workspaces.first?.roleLabel(for: samID), "Owner")
        let joinable = try decoder.decode(Team.self, from: Data(initechTeam.utf8))
        XCTAssertNil(joinable.role)
        XCTAssertNil(joinable.roleLabel(for: StubServer.id))
    }

    func testServersBeforeWorkspacesListEveryConversationAsBefore() async throws {
        let (client, space) = try await signedIn()
        // The 404 only means there are no workspaces: still signed in, no error.
        XCTAssertEqual(workspaceRequests(), 1)
        XCTAssertNotNil(client.workspace)
        XCTAssertNil(space.syncError)
        XCTAssertNil(space.teams)
        XCTAssertNil(space.team)
        XCTAssertFalse(space.switchable)
        XCTAssertFalse(space.noWorkspace)
        XCTAssertEqual(space.inboxTitle, "Test workspace")
        XCTAssertEqual(space.inbox.map(\.id), [StubServer.room, StubServer.legacyRoom, StubServer.dm])
        XCTAssertTrue(space.canCreateChannel)
        XCTAssertEqual(Set(space.members.map(\.id)), [StubServer.id, StubServer.jamieID])
        XCTAssertNil(space.readOnlyNote(try XCTUnwrap(space.room(StubServer.room))))
        // Requests without `workspaceId`, which these servers would reject.
        _ = try await space.startDM(with: [StubServer.jamieID])
        _ = try await space.createChannel("Team updates", private: false, members: [])
        _ = try await space.browse(.search, text: "hello")
        _ = try await space.browse(.saved)
        let bodies = StubServer.bodies.current
        XCTAssertEqual(bodies.map(\.path), ["/api/dms", "/api/conversations"])
        XCTAssertEqual(bodies[0].fields.keys.sorted(), ["userIds"])
        XCTAssertEqual(bodies[1].fields.keys.sorted(), ["memberIds", "name", "private"])
        XCTAssertEqual(bodies[1].fields["name"] as? String, "Team updates")
        XCTAssertEqual(query("/api/search"), ["q": "hello"])
        XCTAssertEqual(query("/api/saved"), [:])
        // The directory refresh asks again, in case the server was upgraded.
        await space.sync(directory: true)
        XCTAssertEqual(workspaceRequests(), 2)
        await space.sync()
        XCTAssertEqual(workspaceRequests(), 2)
    }

    func testRemembersTheChosenWorkspacePerAccountAndFallsBackToTheFirst() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        XCTAssertEqual(space.team?.id, acme, "The first workspace by default")
        XCTAssertEqual(space.inboxTitle, "Acme")
        XCTAssertTrue(space.switchable)
        space.path = [.room(RoomRoute(id: general))]
        space.select(globex)
        XCTAssertEqual(space.team?.id, globex)
        XCTAssertEqual(space.inboxTitle, "Globex")
        XCTAssertEqual(space.path, [])
        XCTAssertEqual(preferences.string(forKey: key), globex)
        // One key per server and account, which doesn't spell out either.
        XCTAssertFalse(key.contains("example") || key.contains(StubServer.id))
        XCTAssertNotEqual(key, Workspace.preferenceKey(origin: StubServer.origin, userID: samID))
        XCTAssertNotEqual(key, Workspace.preferenceKey(origin: "https://other.example.invalid", userID: StubServer.id))
        // Unknown workspaces can't be chosen.
        space.select(initech)
        space.select(UUID().uuidString)
        XCTAssertEqual(space.team?.id, globex)
        // The next start shows the same workspace.
        let next = account()
        await next.restore()
        let restored = try XCTUnwrap(next.workspace, next.error ?? "Restore failed")
        await restored.sync(directory: true)
        XCTAssertEqual(restored.team?.id, globex)
        // Removed from Globex: the first workspace again, from now on.
        StubServer.workspaces { $0 = teams([acmeTeam]) }
        StubServer.conversations { $0 = inbox(acmeRooms) }
        await restored.sync(directory: true)
        XCTAssertEqual(restored.team?.id, acme)
        XCTAssertEqual(preferences.string(forKey: key), acme)
        XCTAssertFalse(restored.switchable, "One workspace and nothing to join")
    }

    func testTheInboxListsTheCurrentWorkspaceWithoutArchivedChannels() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        XCTAssertEqual(space.inbox.map(\.id), [general, random, jamieDM, announcements])
        // Archived channels still open, from a notification, search result or link.
        space.open(oldProject)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: oldProject))])
        XCTAssertNil(space.notice)
        space.select(globex)
        XCTAssertEqual(space.inbox.map(\.id), [design, chatter, news])
        // In no workspace, nothing is listed.
        StubServer.workspaces { $0 = teams([]) }
        await space.sync(directory: true)
        XCTAssertTrue(space.inbox.isEmpty)
    }

    func testTheSwitcherShowsMentionsOrAnUnreadDotForOtherWorkspaces() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        // Globex: the mentions of its joined, unarchived conversations, muted ones included.
        XCTAssertEqual(space.activity(globex), .init(mentions: 3, unread: true))
        XCTAssertTrue(space.activityElsewhere)
        // Only a muted conversation is unread: no dot.
        StubServer.conversations {
            $0 = inbox(acmeRooms + [room(chatter, in: globex, name: "chatter", unread: 5, muted: true),
                                    room(legacy, in: globex, name: "legacy", unread: 4, mentions: 4, archived: true),
                                    room(news, in: globex, name: "news", joined: false, unread: 1)])
        }
        await space.sync()
        XCTAssertEqual(space.activity(globex), .init())
        XCTAssertFalse(space.activityElsewhere)
        // An unread conversation that isn't muted: a dot.
        StubServer.conversations { $0 = inbox(acmeRooms + [room(design, in: globex, name: "design", unread: 1)]) }
        await space.sync()
        XCTAssertEqual(space.activity(globex), .init(mentions: 0, unread: true))
        // The current workspace doesn't count as elsewhere.
        space.select(globex)
        XCTAssertEqual(space.activity(acme), .init(mentions: 0, unread: true))
        XCTAssertTrue(space.activityElsewhere)
        StubServer.conversations { $0 = inbox([room(design, in: globex, name: "design", unread: 1)]) }
        await space.sync()
        XCTAssertFalse(space.activityElsewhere)
        // One workspace with another to join still switches.
        StubServer.workspaces { $0 = teams([acmeTeam], joinable: [initechTeam]) }
        await space.sync(directory: true)
        XCTAssertTrue(space.switchable)
        StubServer.workspaces { $0 = teams([acmeTeam]) }
        await space.sync(directory: true)
        XCTAssertFalse(space.switchable)
    }

    func testOpeningAnotherWorkspacesConversationSwitchesToItFirst() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        XCTAssertEqual(space.team?.id, acme)
        // A notification tap.
        let message = UUID().uuidString
        space.pendingTap = NotificationTarget(["server": StubServer.origin, "userId": StubServer.id,
                                               "conversationId": design, "messageId": message, "kind": "mention"])
        await space.sync()
        XCTAssertEqual(space.team?.id, globex)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: design, focus: message))])
        XCTAssertEqual(preferences.string(forKey: key), globex)
        // A thread in another workspace.
        let root = UUID().uuidString
        space.openThread(root, in: general)
        XCTAssertEqual(space.team?.id, acme)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: general, focus: root)),
                                    .thread(ThreadRoute(roomID: general, rootID: root, focus: nil))])
        // A search or saved result.
        let author = User(id: StubServer.id, name: "Alex", email: "alex@example.invalid", portrait: nil)
        let result = Message(id: UUID().uuidString, conversationId: news, author: author, markdown: "Launch",
                             attachments: [], reactions: [], replyTo: nil, replyCount: 0, pinned: false, huddle: nil,
                             giphyId: nil, createdAt: "2026-12-01T10:00:00.555Z", editedAt: nil)
        space.panel = .saved
        space.open(result)
        XCTAssertNil(space.panel)
        XCTAssertEqual(space.team?.id, globex)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: news, focus: result.id))])
    }

    func testNewConversationsSearchAndSavedStayInTheCurrentWorkspace() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        // Acme's members, me included: the picker lists me first, for notes to myself. Not Globex's Sam.
        XCTAssertEqual(Set(space.members.map(\.id)), [StubServer.id, StubServer.jamieID])
        _ = try await space.startDM(with: [StubServer.jamieID])
        _ = try await space.startDM(with: [StubServer.id])
        _ = try await space.createChannel("launch", private: true, members: [StubServer.jamieID])
        let bodies = StubServer.bodies.current
        XCTAssertEqual(bodies.map { $0.fields["workspaceId"] as? String }, [acme, acme, acme])
        XCTAssertEqual(bodies[0].fields["userIds"] as? [String], [StubServer.jamieID])
        XCTAssertEqual(bodies[1].fields["userIds"] as? [String], [StubServer.id])
        XCTAssertEqual(bodies[2].fields["name"] as? String, "launch")
        XCTAssertEqual(bodies[2].fields["private"] as? Bool, true)
        XCTAssertEqual(bodies[2].fields["memberIds"] as? [String], [StubServer.jamieID])
        let cursor = UUID().uuidString
        _ = try await space.browse(.search, text: " launch plan ")
        _ = try await space.browse(.saved, before: cursor)
        XCTAssertEqual(query("/api/search"), ["q": "launch plan", "workspaceId": acme])
        XCTAssertEqual(query("/api/saved"), ["before": cursor, "workspaceId": acme])
        space.select(globex)
        XCTAssertEqual(Set(space.members.map(\.id)), [StubServer.id, samID])
        _ = try await space.browse(.saved)
        XCTAssertEqual(query("/api/saved"), ["workspaceId": globex])
        // Pins belong to their conversation.
        space.path = [.room(RoomRoute(id: design))]
        _ = try await space.browse(.pins)
        XCTAssertEqual(query("/api/conversations/\(design)/pins"), [:])
        // An empty search asks nothing.
        let requests = StubServer.urls.current.count
        let nothing = try await space.browse(.search, text: "  ")
        XCTAssertNil(nothing)
        XCTAssertEqual(StubServer.urls.current.count, requests)
    }

    func testChannelCreationFollowsTheWorkspacesRules() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        let cases: [(role: String, creation: String, serverAdmin: Bool, allowed: Bool)] = [
            ("member", "members", false, true), ("member", "admins", false, false),
            ("guest", "members", false, false), ("admin", "admins", false, true), ("owner", "admins", false, true),
            // Server administrators manage every workspace like its primary owner.
            ("member", "admins", true, true), ("guest", "admins", true, true)
        ]
        for rule in cases {
            StubServer.workspaces {
                $0 = teams([team(acme, "Acme", role: rule.role, channelCreation: rule.creation)])
            }
            StubServer.users { $0 = directory(alexRole: rule.serverAdmin ? "admin" : "member") }
            await space.sync(directory: true)
            XCTAssertEqual(space.canCreateChannel, rule.allowed, "\(rule)")
        }
        StubServer.workspaces { $0 = teams([]) }
        await space.sync(directory: true)
        XCTAssertFalse(space.canCreateChannel, "No workspace to create it in")
    }

    func testArchivedChannelsAreReadOnlyAndOnlyManagersPostWhereTheyMust() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        func note(_ id: String) -> String? { space.room(id).flatMap { space.readOnlyNote($0) } }
        func posts(_ id: String) -> Bool { space.room(id).map { space.canPost(in: $0) } ?? false }
        XCTAssertEqual(note(oldProject), "This channel is archived. Its history is read-only.")
        XCTAssertFalse(posts(oldProject))
        XCTAssertNil(note(general))
        XCTAssertTrue(posts(general))
        XCTAssertNil(note(jamieDM))
        // Alex owns Acme, so posts where only managers post.
        XCTAssertNil(note(announcements))
        XCTAssertTrue(posts(announcements))
        // A member of Globex replies in threads only.
        XCTAssertEqual(note(news),
                       "Only channel managers, owners and admins can post in #news. You can still reply in threads.")
        XCTAssertFalse(posts(news))
        // A channel manager posts there, and so does a server administrator.
        StubServer.conversations { $0 = inbox([room(news, in: globex, name: "news", posting: "managers",
                                                     managers: [StubServer.id])]) }
        await space.sync()
        XCTAssertTrue(posts(news))
        StubServer.conversations { $0 = inbox([room(news, in: globex, name: "news", posting: "managers")]) }
        StubServer.users { $0 = directory(alexRole: "admin") }
        await space.sync(directory: true)
        XCTAssertTrue(space.serverAdmin)
        XCTAssertTrue(posts(news))
        // Archived beats every role.
        StubServer.conversations { $0 = inbox([room(news, in: globex, name: "news", archived: true,
                                                     managers: [StubServer.id])]) }
        await space.sync()
        XCTAssertEqual(note(news), Workspace.archivedNote)
    }

    func testJoiningAWorkspaceShowsIt() async throws {
        serveWorkspaces()
        let (_, space) = try await signedIn()
        XCTAssertEqual(space.joinable.map(\.id), [initech])
        // Refused: the server's reason.
        await space.join(try XCTUnwrap(space.joinable.first))
        XCTAssertEqual(space.notice, "This workspace is invite only")
        XCTAssertEqual(space.team?.id, acme)
        space.notice = nil
        let joinedTeam = team(initech, "Initech", role: "member")
        StubServer.joined { $0 = joinedTeam }
        StubServer.workspaces { $0 = teams([acmeTeam, globexTeam, joinedTeam]) }
        await space.join(try XCTUnwrap(space.joinable.first))
        XCTAssertEqual(StubServer.requests.current.filter { $0 == "POST /api/workspaces/\(initech)/join" }.count, 2)
        XCTAssertNil(space.notice)
        XCTAssertFalse(space.joiningTeam)
        XCTAssertEqual(space.teams?.map(\.id), [acme, globex, initech])
        XCTAssertEqual(space.team?.id, initech)
        XCTAssertTrue(space.joinable.isEmpty)
        XCTAssertEqual(preferences.string(forKey: key), initech)
    }

    func testInNoWorkspaceTheInboxOffersTheOnesToJoin() async throws {
        StubServer.workspaces { $0 = teams([], joinable: [initechTeam]) }
        StubServer.conversations { $0 = inbox([]) }
        StubServer.users { $0 = #"{"users":[\#(StubServer.user)]}"# }
        let (_, space) = try await signedIn()
        XCTAssertTrue(space.noWorkspace)
        XCTAssertNil(space.team)
        XCTAssertFalse(space.switchable, "The empty state lists them instead")
        XCTAssertEqual(space.inboxTitle, "Test workspace")
        XCTAssertEqual(space.joinable.map(\.id), [initech])
        XCTAssertFalse(space.canCreateChannel)
        XCTAssertTrue(space.members.isEmpty)
        let joinedTeam = team(initech, "Initech", role: "member")
        StubServer.joined { $0 = joinedTeam }
        StubServer.workspaces { $0 = teams([joinedTeam]) }
        await space.join(try XCTUnwrap(space.joinable.first))
        XCTAssertFalse(space.noWorkspace)
        XCTAssertEqual(space.team?.id, initech)
        XCTAssertEqual(space.inboxTitle, "Initech")
    }

    func testAWorkspaceJoinedElsewhereAppearsWithTheNextSync() async throws {
        StubServer.workspaces { $0 = teams([acmeTeam]) }
        StubServer.conversations { $0 = inbox(acmeRooms) }
        StubServer.users { $0 = directory() }
        let (_, space) = try await signedIn()
        XCTAssertEqual(space.teams?.map(\.id), [acme])
        let asked = workspaceRequests()
        // Joined Globex in the browser: its conversations name a workspace the list lacks.
        StubServer.workspaces { $0 = teams([acmeTeam, globexTeam]) }
        StubServer.conversations { $0 = inbox(acmeRooms + globexRooms) }
        await space.sync()
        XCTAssertEqual(space.teams?.map(\.id), [acme, globex])
        XCTAssertEqual(workspaceRequests(), asked + 1)
        await space.sync()
        XCTAssertEqual(workspaceRequests(), asked + 1, "Only when a workspace is new")
        // A workspace the list never names is asked about once, and its conversations stay hidden.
        let unknown = UUID().uuidString.lowercased()
        let stray = UUID().uuidString.lowercased()
        StubServer.conversations { $0 = inbox(acmeRooms + globexRooms + [room(stray, in: unknown, name: "stray")]) }
        await space.sync()
        await space.sync()
        XCTAssertEqual(workspaceRequests(), asked + 2)
        XCTAssertNotNil(space.room(stray))
        XCTAssertFalse(space.inbox.contains { $0.id == stray })
        XCTAssertEqual(space.team?.id, acme)
    }

    func testRefusalsShowTheServersReason() async throws {
        let (client, space) = try await signedIn()
        func refusal(_ status: Int, _ reason: String?) async -> ChatError? {
            var items = [URLQueryItem(name: "status", value: "\(status)")]
            if let reason { items.append(.init(name: "error", value: reason)) }
            do {
                _ = try await space.api.get(OK.self, "/refuse", query: items)
                return nil
            } catch {
                return error as? ChatError
            }
        }
        let archived = await refusal(403, "This channel is archived")
        XCTAssertEqual(archived, .refused(403, "This channel is archived"))
        XCTAssertEqual(archived?.errorDescription, "This channel is archived")
        XCTAssertEqual(archived?.httpStatus, 403)
        let taken = await refusal(409, "A channel with this name already exists")
        XCTAssertEqual(taken?.errorDescription, "A channel with this name already exists")
        XCTAssertEqual(taken?.httpStatus, 409)
        let unavailable = await refusal(400, "Original message is unavailable")
        XCTAssertEqual(unavailable, .refused(400, "Original message is unavailable"))
        XCTAssertEqual(unavailable?.badRequest, true)
        let fields = await refusal(400, "Invalid request fields")
        XCTAssertEqual(fields, .invalidFields)
        let cursor = await refusal(400, "Invalid thread cursor")
        XCTAssertEqual(cursor, .invalidCursor)
        // The server's origin checks mean a wrong address, which the generic text explains.
        let origin = await refusal(403, "Request origin is not allowed")
        XCTAssertEqual(origin, .status(403))
        let crossSite = await refusal(403, "Cross-site request is not allowed")
        XCTAssertEqual(crossSite, .status(403))
        // Without one short, plain line, the generic text.
        let silent = await refusal(409, nil)
        XCTAssertEqual(silent, .status(409))
        let lines = await refusal(403, "Line one\nLine two")
        XCTAssertEqual(lines, .status(403))
        let reversed = await refusal(403, "\u{202E}deliver")
        XCTAssertEqual(reversed, .status(403))
        let long = await refusal(403, String(repeating: "x", count: 301))
        XCTAssertEqual(long, .status(403))
        // Other statuses stay as they were.
        let missing = await refusal(404, "Conversation not found")
        XCTAssertEqual(missing, .status(404))
        XCTAssertNotNil(client.workspace, "None of these end the session")
        // In-app actions show the reason.
        do {
            _ = try await space.createChannel("taken", private: false, members: [])
            XCTFail("The name is in use")
        } catch {
            XCTAssertEqual(error.localizedDescription, "A channel with this name already exists")
        }
    }

    func testChannelNamesShowAsTheServerStoresThem() {
        XCTAssertEqual(NewConversation.channelName("Team Updates"), "team-updates")
        XCTAssertEqual(NewConversation.channelName("Q4 plans: launch!"), "q4-plans-launch")
        // Every space as it's typed, like the web client.
        XCTAssertEqual(NewConversation.channelName(" a  b"), "-a--b")
        XCTAssertEqual(NewConversation.channelName("Café_2026"), "café_2026")
        XCTAssertEqual(NewConversation.channelName("日本語 チーム"), "日本語-チーム")
        XCTAssertEqual(NewConversation.channelName("rocket 🚀"), "rocket-")
        XCTAssertEqual(NewConversation.channelName(String(repeating: "Ab", count: 50)).unicodeScalars.count, 80)
    }
}
