import SwiftUI

struct RoomView: View {
    let space: Workspace
    let route: RoomRoute
    @Environment(\.scenePhase) private var phase
    @Environment(CallCoordinator.self) private var calls: CallCoordinator?
    @State private var history: Timeline
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var visibleTail: String?
    @State private var highlighted: String?
    @State private var marked: String?
    @State private var loading = false
    @State private var sending = false
    @State private var error: String?
    @State private var revision = 0

    init(space: Workspace, route: RoomRoute) {
        self.space = space
        self.route = route
        _history = State(initialValue: Timeline(roomID: route.id))
    }

    private var room: Conversation? { space.room(route.id) }
    private var endpoint: String { "/conversations/\(route.id)" }
    private var active: Bool {
        phase == .active && space.panel == nil && space.path.last == .room(route) && room?.joined == true
    }
    private var draft: Draft {
        get { space.drafts[route.id] ?? Draft() }
        nonmutating set { space.drafts[route.id] = newValue }
    }
    private var readTarget: String? {
        guard room?.unread == true else { return nil }
        return history.readTarget(active: active, visibleTail: visibleTail)
    }

    var body: some View {
        Group {
            if let room, room.joined {
                messages
                    .navigationTitle(space.title(room))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .principal) { header(room) }
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu("Conversation options", systemImage: "ellipsis.circle") {
                                huddleAction
                                Button("Pinned messages", systemImage: "pin") { space.panel = .pins }
                                Button(room.muted == true ? "Unmute" : "Mute", systemImage: "bell.slash") {
                                    Task { await mute(room.muted != true) }
                                }
                                Button("Jump to latest", systemImage: "arrow.down.to.line") {
                                    Task { await load(.latest) }
                                }
                            }
                        }
                    }
                    .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            } else {
                ContentUnavailableView("Conversation unavailable", systemImage: "bubble.left")
            }
        }
        .task(id: active) {
            guard active else { return }
            if !history.loaded { await load(route.focus.map(Window.around) ?? .latest) }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(4))
                guard !Task.isCancelled, active else { return }
                var polled = Set<String>()
                if !loading && !sending && !history.newer { polled = await load(.poll) }
                await refreshHuddles(excluding: polled)
            }
        }
        .task(id: readTarget) { await markRead() }
    }

    /// The conversation's name, with a channel's topic under it.
    private func header(_ room: Conversation) -> some View {
        VStack(spacing: 0) {
            Text(space.title(room)).font(.headline).lineLimit(1)
            if !room.isDM, let topic = room.topic?.trimmed, !topic.isEmpty {
                Text(topic).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// Start a huddle here, join the live one, or leave it. Archived channels have no new huddles.
    @ViewBuilder private var huddleAction: some View {
        if space.config.callsEnabled == true, let calls {
            if calls.isIn(route.id, of: space) {
                Button("Leave huddle", systemImage: "phone.down", role: .destructive) { Task { await calls.leave() } }
            } else if room?.isArchived != true {
                let live = history.messages.contains { $0.huddleState?.live == true }
                Button(live ? "Join huddle" : "Start huddle", systemImage: "headphones") {
                    Task { await calls.join(route.id, in: space) }
                }
            }
        }
    }

    private var messages: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                if history.older, let cursor = history.messages.first?.id {
                    Button("Load older messages") { Task { await load(.earlier(cursor)) } }
                        .padding().disabled(loading)
                }
                ForEach(history.messages) { message in
                    VStack(spacing: 0) {
                        if message.id == room?.firstUnreadId {
                            HStack {
                                Divider().frame(height: 1)
                                Text("New messages").font(.caption.bold()).fixedSize()
                                Divider().frame(height: 1)
                            }.foregroundStyle(Color.iris).padding(.horizontal)
                        }
                        MessageRow(space: space, message: message, action: { handle($0, on: message) })
                    }
                    .background(message.id == highlighted ? Color.selected : .clear)
                    .id(message.id)
                }
                if history.newer, let cursor = history.messages.last?.id {
                    Button("Load newer messages") { Task { await load(.later(cursor)) } }
                        .padding().disabled(loading)
                } else if let last = history.messages.last?.id {
                    Color.clear.frame(height: 12)
                        .onScrollVisibilityChange { visible in
                            if visible { visibleTail = last }
                            else if visibleTail == last { visibleTail = nil }
                        }.id("tail-" + last)
                }
            }
            .scrollTargetLayout()
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if !history.loaded && loading { ProgressView() }
            else if history.loaded && history.messages.isEmpty {
                ContentUnavailableView("No messages yet", systemImage: "bubble.left.and.bubble.right",
                                       description: Text("Start the conversation below."))
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if !history.messages.isEmpty && (visibleTail == nil || history.newer) {
                Button {
                    if history.newer { Task { await load(.latest) } }
                    else { position.scrollTo(edge: .bottom) }
                } label: {
                    Image(systemName: "arrow.down").font(.headline).frame(width: 44, height: 44)
                        .background(.regularMaterial, in: Circle()).shadow(color: .black.opacity(0.13), radius: 5)
                }.padding().accessibilityLabel("Jump to latest")
            }
        }
    }

    private var composer: some View {
        VStack(spacing: 8) {
            Divider()
            if let error {
                HStack {
                    WarningText(message: error)
                    Spacer()
                    Button("Latest") { Task { await load(.latest) } }
                }.padding(.horizontal)
            }
            if let room, let note = space.readOnlyNote(room) {
                Label(note, systemImage: room.isArchived ? "archivebox" : "lock")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal).padding(.vertical, 6)
            } else {
                ComposerField(draft: Binding(get: { draft }, set: { draft = $0 }), placeholder: "Message",
                              sending: sending) { Task { await send() } }
            }
        }
        .padding(.bottom, 8)
        .background(.bar)
    }

    /// Loads a window and returns the IDs it brought, empty when it failed or was superseded.
    @discardableResult
    private func load(_ window: Window) async -> Set<String> {
        revision += 1
        let requested = revision
        loading = true
        defer { if requested == revision { loading = false } }
        do {
            let page = try await space.api.get(MessagePage.self, endpoint + "/messages", query: window.query)
            guard requested == revision, !Task.isCancelled else { return [] }
            let follow = visibleTail != nil || history.messages.isEmpty
            let previous = history.messages.last?.id
            try history.apply(page, window: window)
            error = nil
            switch window {
            case .around(let target):
                highlighted = target
                position.scrollTo(id: target, anchor: .center)
            case .latest:
                highlighted = nil
                position.scrollTo(edge: .bottom)
            case .poll where follow && previous != history.messages.last?.id:
                position.scrollTo(edge: .bottom)
            default: break
            }
            return Set(page.messages.map(\.id))
        } catch {
            guard requested == revision, !Task.isCancelled else { return [] }
            self.error = error.localizedDescription
            return []
        }
    }

    /// The poll covers only the latest page. Keep live huddle notices further up current too.
    private func refreshHuddles(excluding polled: Set<String>) async {
        for id in history.liveHuddles(excluding: polled) {
            guard active, !Task.isCancelled else { return }
            do {
                let page = try await space.api.get(ThreadPage.self, "/messages/\(id)/thread",
                                                   query: ThreadLog.Fetch.root.query)
                guard page.root.id == id else { continue }
                history.refresh(page.root)
            } catch ChatError.status(404) {
                history.remove(id)
            } catch {
                // The next poll tries again.
            }
        }
    }

    private func markRead() async {
        guard let id = readTarget, id != marked else { return }
        do {
            try await Task.sleep(for: .milliseconds(500))
            guard readTarget == id, !Task.isCancelled else { return }
            try await space.api.update("PUT", endpoint + "/read", ["messageId": id])
            marked = id
            await space.sync()
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    private func send() async {
        guard !sending, active, let room, space.canPost(in: room), !draft.text.trimmed.isEmpty else { return }
        sending = true
        defer { sending = false }
        let outgoing = draft
        do {
            _ = try await space.api.post(outgoing, to: route.id)
            if draft.text == outgoing.text { draft.text = "" }
            await load(.latest)
        } catch { space.notice = error.localizedDescription }
    }

    private func mute(_ muted: Bool) async {
        do {
            try await space.api.update("PUT", endpoint + "/mute", ["muted": muted])
            await space.sync()
        } catch { space.notice = error.localizedDescription }
    }

    private func handle(_ action: MessageAction, on message: Message) {
        switch action {
        case .thread:
            let thread = message.thread
            space.openThread(thread.rootID, in: route.id, focus: thread.focus)
        case .jump(let id):
            if history.messages.contains(where: { $0.id == id }) {
                highlighted = id
                position.scrollTo(id: id, anchor: .center)
            } else {
                Task {
                    let loaded = await load(.around(id))
                    // The history leaves out thread-only replies: the server opened it at the
                    // thread root. A quoted reply is in the quoting message's thread.
                    if !loaded.isEmpty, !loaded.contains(id), let root = message.threadRootId {
                        space.openThread(root, in: route.id, focus: id)
                    }
                }
            }
        default:
            Task {
                do {
                    let endpoint = "/messages/\(message.id)"
                    switch action {
                    case .save: try await space.toggleSaved(message); return
                    case .pin:
                        let method = message.pinned == true ? "DELETE" : "PUT"
                        try await space.api.update(method, endpoint + "/pin", [String: String]())
                    case .react(let emoji):
                        let mine = message.reactions.contains { $0.emoji == emoji && $0.userIds.contains(space.me.id) }
                        _ = try await space.api.mutate(Reactions.self, mine ? "DELETE" : "PUT",
                                                       endpoint + "/reactions", ["emoji": emoji])
                    default: return
                    }
                    await load(.around(message.id))
                } catch { space.notice = error.localizedDescription }
            }
        }
    }
}
