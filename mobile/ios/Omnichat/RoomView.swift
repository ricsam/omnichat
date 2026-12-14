import SwiftUI

struct RoomView: View {
    let space: Workspace
    let route: RoomRoute
    @Environment(\.scenePhase) private var phase
    @State private var history: Timeline
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var visibleTail: String?
    @State private var highlighted: String?
    @State private var marked: String?
    @State private var loading = false
    @State private var sending = false
    @State private var error: String?
    @State private var revision = 0
    @FocusState private var typing: Bool

    init(space: Workspace, route: RoomRoute) {
        self.space = space
        self.route = route
        _history = State(initialValue: Timeline(roomID: route.id))
    }

    private var room: Conversation? { space.room(route.id) }
    private var endpoint: String { "/conversations/\(route.id)" }
    private var active: Bool {
        phase == .active && space.panel == nil && space.path.last == route && room?.joined == true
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
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu("Conversation options", systemImage: "ellipsis.circle") {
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
                if !loading && !sending && !history.newer { await load(.poll) }
            }
        }
        .task(id: readTarget) { await markRead() }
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
            if let reply = draft.reply {
                HStack {
                    Image(systemName: "arrowshape.turn.up.left.fill").foregroundStyle(Color.iris)
                    VStack(alignment: .leading) {
                        Text("Reply to \(reply.author.name)").font(.caption.bold()).lineLimit(1)
                        Text(reply.displayText).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Button("Cancel reply", systemImage: "xmark.circle.fill") { draft.reply = nil }
                        .labelStyle(.iconOnly).frame(width: 44, height: 44)
                }.padding(.horizontal)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Message", text: Binding(get: { draft.text }, set: { draft.text = $0 }), axis: .vertical)
                    .lineLimit(1...7).focused($typing)
                    .padding(.horizontal, 14).padding(.vertical, 11)
                    .background(Color.soft, in: RoundedRectangle(cornerRadius: 18))
                Button { Task { await send() } } label: {
                    if sending { ProgressView().frame(width: 44, height: 44) }
                    else { Image(systemName: "arrow.up.circle.fill").font(.system(size: 38)).frame(width: 44, height: 44) }
                }
                .accessibilityLabel("Send message").disabled(sending || draft.text.trimmed.isEmpty)
            }
            .padding(.horizontal, 12).padding(.bottom, 8)
        }.background(.bar)
    }

    private func load(_ window: Window) async {
        revision += 1
        let requested = revision
        loading = true
        defer { if requested == revision { loading = false } }
        do {
            let page = try await space.api.get(MessagePage.self, endpoint + "/messages", query: window.query)
            guard requested == revision, !Task.isCancelled else { return }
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
        } catch {
            guard requested == revision, !Task.isCancelled else { return }
            self.error = error.localizedDescription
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
        guard !sending, active, !draft.text.trimmed.isEmpty else { return }
        sending = true
        defer { sending = false }
        let outgoing = draft
        do {
            _ = try await space.api.post(outgoing, to: route.id)
            if draft.text == outgoing.text { draft.text = "" }
            if draft.reply?.id == outgoing.reply?.id { draft.reply = nil }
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
        case .reply: draft.reply = message; typing = true
        case .jump(let id):
            if history.messages.contains(where: { $0.id == id }) {
                highlighted = id
                position.scrollTo(id: id, anchor: .center)
            } else { Task { await load(.around(id)) } }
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
                        struct Reactions: Decodable { let reactions: [Message.Reaction] }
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
