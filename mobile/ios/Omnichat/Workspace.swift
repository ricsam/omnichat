import CryptoKit
import Foundation
import Observation

struct RoomRoute: Hashable {
    let id: String
    var focus: String?
}

/// A thread pushed above its conversation. `focus` is a reply to highlight once loaded.
struct ThreadRoute: Hashable {
    let roomID: String
    let rootID: String
    var focus: String?
}

enum Route: Hashable {
    case room(RoomRoute)
    case thread(ThreadRoute)

    var roomID: String {
        switch self {
        case .room(let room): room.id
        case .thread(let thread): thread.roomID
        }
    }
}

/// Where a notification tap or a link to a message leads.
enum Destination: Equatable {
    case room(String, focus: String?)
    /// A reply kept in its thread is not in the history: open the thread at it instead.
    case thread(room: String, root: String, focus: String?)

    init(_ message: Message) {
        if message.threadOnly == true, let root = message.threadRootId, root != message.id {
            self = .thread(room: message.conversationId, root: root, focus: message.id)
        } else {
            self = .room(message.conversationId, focus: message.id)
        }
    }
}

/// A composer's unsent text, in memory per conversation and per thread.
struct Draft {
    var text = ""
}

enum Panel: String, Identifiable {
    case settings = "Account"
    case compose = "New conversation"
    case saved = "Saved messages"
    case search = "Search messages"
    case pins = "Pinned messages"
    case huddle = "Huddle"
    var id: String { rawValue }
}

/// Replaced wholesale on sign-out, including navigation, drafts and pending requests.
@MainActor @Observable
final class Workspace: Identifiable {
    let id: UUID
    let api: API
    let me: User
    /// Fetched at sign-in, and again when the app returns to the foreground with push on.
    var config: PublicConfig
    var rooms: [Conversation] = []
    var users: [String: User] = [:]
    var saved = Set<String>()
    var drafts: [String: Draft] = [:]
    /// Thread composers' drafts by root ID, in memory like `drafts`.
    var threadDrafts: [String: Draft] = [:]
    /// The server predates thread-only replies (before 0.3.0) and shows every thread reply
    /// in the conversation. Learned from the first rejected thread-only reply.
    var legacyThreads = false
    var path: [Route] = []
    var panel: Panel?
    var notice: String?
    var syncError: String?
    var loaded = false
    var dndUntil: Date?
    var pushToken: String?
    /// The PushKit token registered with `pushToken`, on servers that ring phones for huddles.
    var voipToken: String?
    /// How `pushToken` is registered, and since when.
    var pushRegistration: PushRegistration?
    var pendingTap: NotificationTarget?
    /// My workspaces on a server with workspaces (0.7.0), in the order I joined them. Nil on older
    /// servers, which answer 404: they list every conversation and have no switcher.
    var teams: [Team]?
    /// Open workspaces I may join (for server administrators, every other one).
    var joinable: [Team] = []
    /// A workspace join is under way.
    var joiningTeam = false
    /// The workspace I chose last, remembered for this server and account.
    private var selectedTeamID: String?
    private let preferences: UserDefaults
    /// Workspaces of conversations missing from `teams`, which the list was fetched again for.
    @ObservationIgnored private var askedAbout = Set<String>()
    private var revision = 0

    init(id: UUID, api: API, me: User, config: PublicConfig, preferences: UserDefaults = .standard) {
        self.id = id
        self.api = api
        self.me = me
        self.config = config
        self.preferences = preferences
        self.pushToken = api.session.pushToken
        self.voipToken = api.session.voipToken
        self.pushRegistration = api.session.pushRegistration
        selectedTeamID = preferences.string(forKey: Self.preferenceKey(origin: api.session.origin, userID: me.id))
    }

    /// Where the chosen workspace is remembered: in plain preferences, it isn't a secret, under a key
    /// that doesn't spell out the server or the account.
    static func preferenceKey(origin: String, userID: String) -> String {
        let account = SHA256.hash(data: Data("\(origin)\n\(userID)".utf8))
        return "workspace." + account.map { String(format: "%02x", $0) }.joined()
    }

    func title(_ room: Conversation) -> String {
        if !room.isDM { return room.name }
        let people = room.memberIds.filter { $0 != me.id }.map { users[$0]?.name ?? "Unavailable user" }
        return people.isEmpty ? "\(users[me.id]?.name ?? me.name) (you)" : people.joined(separator: ", ")
    }

    /// How CallKit and the huddle screen name a conversation's huddle.
    func callTitle(_ room: Conversation) -> String {
        room.isDM ? title(room) : "#\(room.name)"
    }

    func room(_ id: String) -> Conversation? { rooms.first { $0.id == id } }

    /// A member's name in huddle notices and similar lists.
    func name(_ id: String) -> String { users[id]?.name ?? "Former member" }

    func sync(directory: Bool = false) async {
        revision += 1
        let requested = revision
        do {
            // The workspaces first, so that the first inbox already shows only the current one.
            var refreshed = directory || !loaded
            var list: TeamList?
            if refreshed { list = try await fetchTeams() }
            let inbox = try await api.get(Inbox.self, "/conversations")
            guard revision == requested, !Task.isCancelled else { return }
            let conversations = inbox.conversations.filter { UUID(uuidString: $0.id) != nil }
            // A conversation in a workspace the list lacks: I joined that workspace elsewhere.
            if !refreshed, let teams {
                let unknown = Set(conversations.compactMap(\.workspaceId)).subtracting(teams.map(\.id))
                if !unknown.isSubset(of: askedAbout) {
                    askedAbout.formUnion(unknown)
                    list = try await fetchTeams()
                    refreshed = true
                    guard revision == requested, !Task.isCancelled else { return }
                }
            }
            if refreshed { apply(list) }
            rooms = conversations
            loaded = true
            syncError = nil
            if let tap = pendingTap {
                pendingTap = nil
                if room(tap.conversationID)?.joined == true {
                    show(tap.destination)
                } else {
                    notice = "You no longer have access to that conversation."
                }
            }
            if directory || users.isEmpty {
                let people = try await api.get(Directory.self, "/users")
                users = Dictionary(people.users.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                // Older servers do not expose saved messages or quiet hours.
                if let result = try? await api.get(Saved.self, "/saved/ids") { saved = Set(result.ids) }
                if let quiet = try? await api.get(QuietHours.self, "/me/notifications") {
                    dndUntil = quiet.dndUntil?.apiDate
                }
            }
        } catch {
            if !Task.isCancelled, revision == requested { syncError = error.localizedDescription }
        }
    }

    func open(_ id: String, focus: String? = nil) {
        guard let room = room(id), room.joined else {
            notice = "This conversation is unavailable."
            return
        }
        follow(room)
        panel = nil
        path = [.room(RoomRoute(id: room.id, focus: focus ?? room.firstUnreadId))]
    }

    /// Search, saved and pinned results.
    func open(_ message: Message) { show(Destination(message)) }

    /// Pushes the thread above its conversation, or opens the conversation at the root first.
    func openThread(_ rootID: String, in roomID: String, focus: String? = nil) {
        guard let room = room(roomID), room.joined, UUID(uuidString: rootID) != nil,
              focus.map({ UUID(uuidString: $0) != nil }) ?? true else {
            notice = "This conversation is unavailable."
            return
        }
        follow(room)
        panel = nil
        let thread = Route.thread(ThreadRoute(roomID: room.id, rootID: rootID, focus: focus))
        if case .room(let current)? = path.last, current.id == room.id {
            path.append(thread)
        } else {
            path = [.room(RoomRoute(id: room.id, focus: rootID)), thread]
        }
    }

    func show(_ destination: Destination) {
        switch destination {
        case .room(let id, let focus): open(id, focus: focus)
        case .thread(let room, let root, let focus): openThread(root, in: room, focus: focus)
        }
    }

    func join(_ result: Conversation) {
        guard UUID(uuidString: result.id) != nil else { return }
        revision += 1
        rooms.removeAll { $0.id == result.id }
        rooms.append(result)
        open(result.id)
    }

    /// Posts a reply in a thread, kept there unless `alsoSend`. Servers before 0.3.0 reject
    /// `threadOnly`: then nothing is posted, the workspace remembers it and this returns nil, so
    /// the person can send the reply again, now also to the conversation.
    func reply(_ draft: Draft, root rootID: String, in roomID: String, alsoSend: Bool) async throws -> Message? {
        let threadOnly = !alsoSend && !legacyThreads
        do {
            return try await api.post(draft, to: roomID, thread: rootID, threadOnly: threadOnly)
        } catch ChatError.invalidFields where threadOnly {
            legacyThreads = true
            return nil
        }
    }

    /// The web client's huddle page for a conversation, at the signed-in origin.
    func huddleURL(_ roomID: String) -> URL? {
        guard let room = room(roomID), UUID(uuidString: room.id) != nil,
              var parts = URLComponents(string: api.session.origin) else { return nil }
        parts.path = "/\(room.isDM ? "dm" : "channels")/\(room.id)/huddle"
        return parts.url
    }

    func toggleSaved(_ message: Message) async throws {
        let remove = saved.contains(message.id)
        try await api.update(remove ? "DELETE" : "PUT", "/messages/\(message.id)/save", [String: String]())
        if remove { saved.remove(message.id) } else { saved.insert(message.id) }
    }

    func quiet(until: Date?) async throws {
        // A full date and time with its zone: the server rejects anything less.
        let body = ["dndUntil": until?.ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))]
        let result = try await api.mutate(QuietHours.self, "PUT", "/me/notifications", body)
        dndUntil = result.dndUntil?.apiDate
    }

    // MARK: Workspaces

    /// The workspace the inbox shows: the one I chose last while I'm still in it, else my first. Nil on
    /// servers before workspaces, and when I'm in none.
    var team: Team? {
        guard let teams else { return nil }
        return teams.first { $0.id == selectedTeamID } ?? teams.first
    }

    /// On a server with workspaces I'm in none of them, for example after being removed from the last.
    var noWorkspace: Bool { teams?.isEmpty == true }

    /// The inbox title switches workspaces when there's another one of mine, or one to join.
    var switchable: Bool { team != nil && ((teams?.count ?? 0) > 1 || !joinable.isEmpty) }

    /// The inbox title: the current workspace, else the server's name.
    var inboxTitle: String { team?.name ?? config.name }

    /// Whether `room` is in the workspace the inbox shows. On servers before workspaces every one is.
    func inTeam(_ room: Conversation) -> Bool {
        guard teams != nil else { return true }
        return team != nil && room.workspaceId == team?.id
    }

    /// What the inbox lists: the current workspace's conversations without archived channels, which
    /// still open from notifications, search results and links.
    var inbox: [Conversation] { rooms.filter { inTeam($0) && !$0.isArchived } }

    /// What the switcher shows next to another workspace.
    struct Activity: Equatable {
        var mentions = 0
        /// Unread messages in a conversation that isn't muted.
        var unread = false
    }

    /// The mentions and unread messages in a workspace's joined, unarchived conversations.
    func activity(_ teamID: String) -> Activity {
        rooms.reduce(into: Activity()) { activity, room in
            guard room.workspaceId == teamID, room.joined, !room.isArchived else { return }
            activity.mentions += max(0, room.mentionCount ?? 0)
            if room.muted != true, room.unread { activity.unread = true }
        }
    }

    /// Another of my workspaces has mentions or unread messages.
    var activityElsewhere: Bool {
        (teams ?? []).contains { $0.id != team?.id && activity($0.id) != Activity() }
    }

    /// Who a new conversation can include: the current workspace's members, me included (everyone in
    /// the directory on servers before workspaces).
    var members: [User] {
        guard teams != nil else { return Array(users.values) }
        guard let team else { return [] }
        return users.values.filter { $0.id == me.id || $0.workspaces?[team.id] != nil }
    }

    /// A server administrator manages every workspace like its primary owner.
    var serverAdmin: Bool { (users[me.id]?.role ?? me.role) == "admin" }

    /// `canCreateChannel` in shared/permissions.ts, in the current workspace. Servers before
    /// workspaces let everyone create channels.
    var canCreateChannel: Bool {
        guard teams != nil else { return true }
        guard let team else { return false }
        if serverAdmin || team.role == "owner" || team.role == "admin" { return true }
        return team.role != nil && team.role != "guest" && team.channelCreation == "members"
    }

    /// Whether I can post in `room`: top-level messages, and thread replies also sent there
    /// (`channelAbilities(…).post` in shared/permissions.ts). Archived channels are read-only. Where
    /// only managers post, I must be a channel manager, an owner or admin of its workspace, or a
    /// server administrator.
    func canPost(in room: Conversation) -> Bool {
        guard !room.isArchived else { return false }
        guard !room.isDM, room.posting == "managers" else { return true }
        let role = teams?.first { $0.id == room.workspaceId }?.role
        return serverAdmin || room.managerIds?.contains(me.id) == true || role == "owner" || role == "admin"
    }

    static let archivedNote = "This channel is archived. Its history is read-only."

    /// What replaces the conversation's composer where I can't post, nil where I can.
    func readOnlyNote(_ room: Conversation) -> String? {
        if room.isArchived { return Self.archivedNote }
        guard canPost(in: room) else {
            return "Only channel managers, owners and admins can post in #\(room.name). You can still reply in threads."
        }
        return nil
    }

    /// Shows another of my workspaces in the inbox, and remembers it for this server and account.
    func select(_ teamID: String) {
        guard teamID != team?.id, teams?.contains(where: { $0.id == teamID }) == true else { return }
        remember(teamID)
        path = []
    }

    /// Joins an open workspace, then shows it.
    func join(_ candidate: Team) async {
        guard !joiningTeam, UUID(uuidString: candidate.id) != nil else { return }
        joiningTeam = true
        defer { joiningTeam = false }
        do {
            let joined = try await api.mutate(TeamResult.self, "POST", "/workspaces/\(candidate.id)/join",
                                              [String: String]()).workspace
            guard joined.id == candidate.id else { throw ChatError.invalidResponse }
            // A sync that started before would leave it out again.
            revision += 1
            teams = (teams ?? []).filter { $0.id != joined.id } + [joined]
            joinable.removeAll { $0.id == joined.id }
            remember(joined.id)
            path = []
            await sync(directory: true)
        } catch {
            notice = error.localizedDescription
        }
    }

    /// Starts, or reopens, a direct message with `people` in the current workspace. With only me, it's
    /// my notes to myself, one in each workspace.
    func startDM(with people: [String]) async throws -> Conversation {
        struct Body: Encodable { let workspaceId: String?; let userIds: [String] }
        let body = Body(workspaceId: team?.id, userIds: people)
        return try await api.mutate(RoomResult.self, "POST", "/dms", body).conversation
    }

    /// Creates a channel in the current workspace.
    func createChannel(_ name: String, private isPrivate: Bool, members: [String]) async throws -> Conversation {
        struct Body: Encodable { let workspaceId: String?; let name: String; let `private`: Bool; let memberIds: [String] }
        let body = Body(workspaceId: team?.id, name: name, private: isPrivate, memberIds: members)
        return try await api.mutate(RoomResult.self, "POST", "/conversations", body).conversation
    }

    /// Search results, saved messages or the open conversation's pins, newest first, before the
    /// message `before`. Search and saved messages stay in the current workspace.
    func browse(_ panel: Panel, text: String = "", before: String? = nil) async throws -> MessagePage? {
        var items: [URLQueryItem] = []
        if let before { items.append(.init(name: "before", value: before)) }
        let scope = team.map { [URLQueryItem(name: "workspaceId", value: $0.id)] } ?? []
        switch panel {
        case .search:
            guard !text.trimmed.isEmpty else { return nil }
            items.append(.init(name: "q", value: text.trimmed))
            return try await api.get(MessagePage.self, "/search", query: items + scope)
        case .saved:
            return try await api.get(MessagePage.self, "/saved", query: items + scope)
        case .pins:
            guard let room = path.last?.roomID else { return nil }
            return try await api.get(MessagePage.self, "/conversations/\(room)/pins", query: items)
        default: return nil
        }
    }

    /// `GET /api/workspaces`; nil from servers before workspaces, which answer 404.
    private func fetchTeams() async throws -> TeamList? {
        do { return try await api.get(TeamList.self, "/workspaces") }
        catch ChatError.status(404) { return nil }
    }

    private func apply(_ list: TeamList?) {
        guard let list else {
            teams = nil
            joinable = []
            return
        }
        var seen = Set<String>()
        let mine = list.workspaces.filter { UUID(uuidString: $0.id) != nil && seen.insert($0.id).inserted }
        teams = mine
        joinable = (list.joinable ?? []).filter { UUID(uuidString: $0.id) != nil && seen.insert($0.id).inserted }
        // The workspace I chose is gone, because I left or was removed: my first one from now on.
        if !mine.contains(where: { $0.id == selectedTeamID }), selectedTeamID != mine.first?.id {
            remember(mine.first?.id)
        }
    }

    private func remember(_ teamID: String?) {
        selectedTeamID = teamID
        preferences.set(teamID, forKey: Self.preferenceKey(origin: api.session.origin, userID: me.id))
    }

    /// Opening a conversation from another of my workspaces shows that workspace first.
    private func follow(_ room: Conversation) {
        guard let teamID = room.workspaceId, teamID != team?.id,
              teams?.contains(where: { $0.id == teamID }) == true else { return }
        remember(teamID)
    }
}
