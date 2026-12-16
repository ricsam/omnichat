import SwiftUI

struct InboxView: View {
    @Bindable var space: Workspace
    let account: Account
    @Environment(\.scenePhase) private var phase
    @State private var filter = ""
    @State private var joining = false

    /// The current workspace's conversations, without archived channels.
    private var rooms: [Conversation] {
        space.inbox.filter { filter.isEmpty || space.title($0).localizedCaseInsensitiveContains(filter) }
    }

    var body: some View {
        NavigationStack(path: $space.path) {
            List {
                if let error = space.syncError {
                    Section {
                        WarningText(message: error)
                        Button("Retry") { Task { await space.sync(directory: true) } }
                    }
                }
                if space.noWorkspace {
                    NoWorkspace(space: space)
                } else {
                    if filter.isEmpty {
                        Section {
                            Button("Search messages", systemImage: "magnifyingglass") { space.panel = .search }
                            Button("Saved messages", systemImage: "bookmark") { space.panel = .saved }
                        }.listRowBackground(Color.card)
                    }
                    section("Channels", rooms.filter { !$0.isDM && $0.joined })
                    section("Direct messages", rooms.filter(\.isDM))
                    section("Discover channels", rooms.filter { !$0.joined })
                    if rooms.isEmpty, space.loaded {
                        ContentUnavailableView("No conversations", systemImage: "bubble.left.and.bubble.right",
                                               description: Text(filter.isEmpty ? "Start a conversation using the compose button." : "Try another name."))
                            .listRowBackground(Color.clear)
                    }
                }
            }
            .scrollContentBackground(.hidden).background(Color.rail)
            .overlay { if !space.loaded && space.syncError == nil { ProgressView() } }
            .refreshable { await space.sync(directory: true) }
            .navigationTitle(space.inboxTitle)
            .navigationBarTitleDisplayMode(space.switchable ? .inline : .large)
            .searchable(text: $filter, prompt: "Filter channels and people")
            .toolbar {
                if space.switchable {
                    ToolbarItem(placement: .principal) { WorkspaceMenu(space: space) }
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button { space.panel = .settings } label: { Avatar(user: space.me, size: 32) }
                        .accessibilityLabel("Account settings")
                }
                if !space.noWorkspace {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("New conversation", systemImage: "square.and.pencil") { space.panel = .compose }
                    }
                }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .room(let room): RoomView(space: space, route: room).id(room)
                case .thread(let thread): ThreadView(space: space, route: thread).id(thread)
                }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) { CallBar(space: space) }
        .task(id: phase) {
            guard phase == .active else { return }
            var tick = 0
            while !Task.isCancelled {
                await space.sync(directory: tick.isMultiple(of: 5))
                tick += 1
                try? await Task.sleep(for: .seconds(6))
            }
        }
        .sheet(item: $space.panel) { panel in
            NavigationStack {
                Group {
                    switch panel {
                    case .settings: AccountView(space: space, account: account)
                    case .compose: NewConversation(space: space)
                    case .search, .saved, .pins: MessageBrowser(space: space, panel: panel)
                    case .huddle: CallView(space: space)
                    }
                }
                .navigationTitle(panel.rawValue)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Close") { space.panel = nil } }
                }
                .notice(for: space, active: true)
            }
        }
        .notice(for: space, active: space.panel == nil)
    }

    @ViewBuilder private func section(_ title: String, _ items: [Conversation]) -> some View {
        if !items.isEmpty {
            Section(title) {
                ForEach(items) { room in
                    Button { open(room) } label: { RoomRow(space: space, room: room) }
                        .disabled(joining)
                        .listRowBackground(Color.card)
                }
            }
        }
    }

    private func open(_ room: Conversation) {
        if room.joined { space.open(room.id); return }
        guard !joining else { return }
        joining = true
        Task {
            defer { joining = false }
            do {
                let joined = try await space.api.mutate(RoomResult.self, "POST", "/conversations/\(room.id)/join", [String: String]())
                space.join(joined.conversation)
            } catch { space.notice = error.localizedDescription }
        }
    }
}

private extension View {
    func notice(for space: Workspace, active: Bool) -> some View {
        alert("Omnichat", isPresented: Binding(get: { active && space.notice != nil }, set: { if !$0 { space.notice = nil } })) {
            Button("OK") { space.notice = nil }
        } message: { Text(space.notice ?? "") }
    }
}

private struct RoomRow: View {
    let space: Workspace
    let room: Conversation

    var body: some View {
        HStack(spacing: 12) {
            if room.isDM, room.memberIds == [space.me.id] {
                Avatar(user: space.users[space.me.id] ?? space.me)
            } else if room.isDM, room.memberIds.count == 2,
               let other = room.memberIds.first(where: { $0 != space.me.id }), let user = space.users[other] {
                Avatar(user: user)
            } else {
                Image(systemName: room.isDM ? "person.2.fill" : room.symbol)
                    .font(.headline).foregroundStyle(Color.iris)
                    .frame(width: 40, height: 40)
                    .background(Color.selected, in: RoundedRectangle(cornerRadius: 12))
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(space.title(room)).fontWeight(room.unread ? .bold : .medium).foregroundStyle(Color.ink).lineLimit(1)
                if let draft = space.drafts[room.id], !draft.text.trimmed.isEmpty {
                    Text("Draft: \(draft.text)").font(.caption).foregroundStyle(Color.iris).lineLimit(1)
                } else if !room.description.isEmpty {
                    Text(room.description).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if room.muted == true {
                Image(systemName: "bell.slash.fill").font(.caption).foregroundStyle(.secondary).accessibilityLabel("Muted")
            }
            if !room.joined {
                Text("Join").font(.subheadline.bold()).foregroundStyle(Color.iris)
            } else if let count = room.unreadCount, count > 0 {
                let mentions = room.mentionCount ?? 0
                Text("\(mentions > 0 ? "@ " : "")\(count)")
                    .font(.caption.bold()).monospacedDigit().foregroundStyle(Color.onIris)
                    .padding(.horizontal, 8).frame(minHeight: 24).background(Color.iris, in: Capsule())
                    .accessibilityLabel("\(count) unread, \(mentions) mentions")
            }
        }
        .padding(.vertical, 4).contentShape(Rectangle())
    }
}
