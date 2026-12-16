import SwiftUI

/// A thread above its conversation: the root, then every reply, oldest first, and a composer
/// whose replies stay in the thread unless also sent to the conversation.
struct ThreadView: View {
    let space: Workspace
    let route: ThreadRoute
    @Environment(\.scenePhase) private var phase
    @State private var log: ThreadLog
    @State private var position = ScrollPosition(edge: .top)
    @State private var highlighted: String?
    @State private var loading = false
    @State private var sending = false
    @State private var error: String?
    /// Why the thread can no longer be shown.
    @State private var gone: String?
    @State private var alsoSend = false
    /// The server rejected a thread-only reply: it shows every reply in the conversation.
    @State private var legacyNote = false
    @State private var revision = 0

    init(space: Workspace, route: ThreadRoute) {
        self.space = space
        self.route = route
        _log = State(initialValue: ThreadLog(roomID: route.roomID, rootID: route.rootID))
    }

    private var room: Conversation? { space.room(route.roomID) }
    private var active: Bool {
        phase == .active && space.panel == nil && space.path.last == .thread(route) && room?.joined == true
    }
    private var draft: Draft {
        get { space.threadDrafts[route.rootID] ?? Draft() }
        nonmutating set { space.threadDrafts[route.rootID] = newValue }
    }
    /// A huddle's chat is the thread of its notice.
    private var huddle: Bool { log.root?.huddle == true }

    var body: some View {
        Group {
            if let room, room.joined {
                if let gone {
                    ContentUnavailableView("Thread unavailable", systemImage: "bubble.left.and.bubble.right",
                                           description: Text(gone))
                } else {
                    replies(in: room)
                        .safeAreaInset(edge: .bottom, spacing: 0) {
                            if log.loaded { composer(for: room) }
                        }
                }
            } else {
                ContentUnavailableView("Conversation unavailable", systemImage: "bubble.left")
            }
        }
        .navigationTitle("Thread")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let room {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 0) {
                        Text("Thread").font(.headline)
                        Text(room.isDM ? space.title(room) : "#\(room.name)")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                }
            }
        }
        .task(id: active) {
            guard active, gone == nil else { return }
            if !log.loaded { await open() }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(4))
                guard !Task.isCancelled, active, gone == nil else { return }
                if !loading && !sending { await load(log.poll) }
            }
        }
    }

    private func replies(in room: Conversation) -> some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                if let root = log.root {
                    row(root, in: room)
                    divider
                    if log.count == 0 {
                        Text(huddle
                             ? "No messages yet. Everyone in this conversation can read the huddle chat, also after the huddle ends."
                             : "Be the first to reply.")
                            .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity).padding()
                    }
                    ForEach(log.replies) { row($0, in: room) }
                    if log.hasMore, let last = log.replies.last?.id {
                        Button(huddle ? "Load more messages" : "Load more replies") {
                            Task { await load(.more(after: last, limit: ThreadLog.pageSize)) }
                        }
                        .padding().disabled(loading)
                    }
                    ForEach(log.live) { row($0, in: room) }
                }
            }
            .scrollTargetLayout()
        }
        .scrollPosition($position)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if !log.loaded {
                if loading { ProgressView() }
                else if let error {
                    VStack(spacing: 12) {
                        WarningText(message: error)
                        Button(huddle ? "Reload chat" : "Reload thread") { Task { await open() } }
                    }.padding()
                }
            }
        }
    }

    private var divider: some View {
        let count = log.count
        let noun = huddle ? (count == 1 ? "message" : "messages") : (count == 1 ? "reply" : "replies")
        return HStack {
            Rectangle().fill(.separator).frame(height: 1)
            Text("\(count) \(noun)").font(.caption.bold()).foregroundStyle(.secondary).fixedSize()
            Rectangle().fill(.separator).frame(height: 1)
        }
        .padding(.horizontal).padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func row(_ message: Message, in room: Conversation) -> some View {
        // On a server before 0.3.0 every reply is also in the conversation.
        let alsoSent = message.threadRootId != nil && message.threadOnly != true
        return MessageRow(space: space, message: message,
                          note: alsoSent ? (room.isDM ? "Also sent as direct message" : "Also sent to #\(room.name)") : nil,
                          thread: route.rootID) { handle($0, on: message) }
            .background(message.id == highlighted ? Color.selected : .clear)
            .id(message.id)
    }

    private func composer(for room: Conversation) -> some View {
        // Where only managers post, everyone still replies in the thread, without also sending.
        let mayAlsoSend = space.canPost(in: room)
        return VStack(spacing: 8) {
            Divider()
            if let error, log.loaded {
                HStack {
                    WarningText(message: error)
                    Spacer()
                    Button("Reload") { Task { await load(.first(limit: ThreadLog.pollSize)) } }
                }.padding(.horizontal)
            }
            if room.isArchived {
                Label(Workspace.archivedNote, systemImage: "archivebox")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal).padding(.vertical, 6)
            } else {
                if legacyNote {
                    Label("This server shows every thread reply in the conversation. Send again to post it there.",
                          systemImage: "info.circle")
                        .font(.footnote).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal)
                }
                ComposerField(draft: Binding(get: { draft }, set: { draft = $0 }), placeholder: "Reply",
                              sending: sending) { Task { await send() } }
                if !space.legacyThreads {
                    Toggle(room.isDM ? "Also send as direct message" : "Also send to #\(room.name)",
                           isOn: mayAlsoSend ? $alsoSend : .constant(false))
                        .disabled(!mayAlsoSend)
                        .font(.subheadline).tint(.iris)
                        .foregroundStyle(mayAlsoSend ? Color.primary : Color.secondary)
                        .padding(.horizontal)
                }
            }
        }
        .padding(.bottom, 8)
        .background(.bar)
    }

    /// The first page, then later pages until the reply to highlight has loaded.
    private func open() async {
        await load(.first(limit: ThreadLog.pageSize))
        guard let focus = route.focus else { return }
        var pages = 0
        while !log.contains(focus), log.hasMore, let last = log.replies.last?.id,
              pages < 20, error == nil, gone == nil, !Task.isCancelled {
            await load(.more(after: last, limit: ThreadLog.pollSize))
            pages += 1
        }
        if log.contains(focus) {
            highlighted = focus
            position.scrollTo(id: focus, anchor: .center)
        }
    }

    private func load(_ fetch: ThreadLog.Fetch) async {
        revision += 1
        let requested = revision
        loading = true
        defer { if requested == revision { loading = false } }
        do {
            let page = try await space.api.get(ThreadPage.self, "/messages/\(route.rootID)/thread", query: fetch.query)
            guard requested == revision, !Task.isCancelled else { return }
            try log.apply(page, as: fetch)
            error = nil
        } catch ChatError.invalidCursor {
            // The reply the page continued from was deleted. Start again from the root.
            guard requested == revision, !Task.isCancelled else { return }
            await load(.first(limit: ThreadLog.pollSize))
        } catch ChatError.status(404) {
            guard requested == revision else { return }
            gone = "This thread was deleted."
        } catch is ThreadLog.Unavailable {
            guard requested == revision else { return }
            gone = "This thread is no longer available."
        } catch {
            guard requested == revision, !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }

    private func send() async {
        guard !sending, active, log.loaded, let room, !room.isArchived, !draft.text.trimmed.isEmpty else { return }
        sending = true
        defer { sending = false }
        let outgoing = draft
        do {
            guard let message = try await space.reply(outgoing, root: route.rootID, in: route.roomID,
                                                      alsoSend: alsoSend && space.canPost(in: room)) else {
                // Nothing was posted. Keep the draft for sending again.
                legacyNote = true
                return
            }
            legacyNote = false
            alsoSend = false
            if draft.text == outgoing.text { draft.text = "" }
            log.add(message)
            position.scrollTo(edge: .bottom)
            await load(log.poll)
        } catch { space.notice = error.localizedDescription }
    }

    private func handle(_ action: MessageAction, on message: Message) {
        switch action {
        case .thread: break
        case .jump(let id):
            // A quote inside a thread is always of an earlier message in it.
            guard log.contains(id) else { return }
            highlighted = id
            position.scrollTo(id: id, anchor: .center)
        case .save, .pin, .react:
            Task {
                do {
                    let endpoint = "/messages/\(message.id)"
                    switch action {
                    case .save: try await space.toggleSaved(message)
                    case .pin:
                        let pinned = message.pinned == true
                        try await space.api.update(pinned ? "DELETE" : "PUT", endpoint + "/pin", [String: String]())
                        log.update(message.id) { $0.pinned = !pinned }
                    case .react(let emoji):
                        let mine = message.reactions.contains { $0.emoji == emoji && $0.userIds.contains(space.me.id) }
                        let result = try await space.api.mutate(Reactions.self, mine ? "DELETE" : "PUT",
                                                                endpoint + "/reactions", ["emoji": emoji])
                        log.update(message.id) { $0.reactions = result.reactions }
                    default: return
                    }
                } catch { space.notice = error.localizedDescription }
            }
        }
    }
}
