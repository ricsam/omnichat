import AVKit
import SwiftUI

extension Workspace {
    /// "Huddle with Jamie" in a direct message, "Huddle in #design" in a channel.
    func huddleTitle(_ roomID: String) -> String {
        guard let room = room(roomID) else { return "Huddle" }
        return room.isDM ? "Huddle with \(title(room))" : "Huddle in #\(room.name)"
    }
}

/// Shown above the app while this phone is in a huddle. Tap it for the huddle screen.
struct CallBar: View {
    let space: Workspace
    @Environment(CallCoordinator.self) private var calls: CallCoordinator?
    @Environment(\.scenePhase) private var phase

    var body: some View {
        if let calls, let call = calls.current, call.space === space {
            HStack(spacing: 10) {
                Button { space.panel = .huddle } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "headphones").font(.headline).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(space.huddleTitle(call.roomID)).font(.subheadline.bold()).lineLimit(1)
                            HStack(spacing: 6) {
                                CallClock(call: call).font(.caption.monospacedDigit())
                                // Others still see you while you read the chat.
                                if call.camera.on {
                                    Label("Camera on", systemImage: "video.fill").font(.caption)
                                }
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .accessibilityHint("Opens the huddle controls")
                Button { Task { await calls.setMuted(!call.muted) } } label: {
                    Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill").frame(width: 44, height: 44)
                }
                .accessibilityLabel(call.muted ? "Unmute" : "Mute")
                Button { Task { await calls.leave() } } label: {
                    Image(systemName: "phone.down.fill").frame(width: 44, height: 44)
                        .background(Color.danger, in: Circle())
                }
                .accessibilityLabel("Leave huddle")
            }
            .foregroundStyle(Color.onIris)
            .padding(.horizontal).padding(.vertical, 4)
            .background(Color.iris)
            .task(id: call.id) {
                // Who is in it and since when, while the app is open.
                while !Task.isCancelled {
                    if phase == .active { await calls.refresh() }
                    try? await Task.sleep(for: .seconds(4))
                }
            }
        }
    }
}

/// "Connecting…" until joined, then the time since the huddle started.
private struct CallClock: View {
    let call: HuddleCall

    var body: some View {
        if call.phase != .connected {
            Text("Connecting…")
        } else if let started = call.notice?.huddleState?.startedAt {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(HuddleState.elapsed(since: started, now: context.date))
            }
        } else {
            Text("Connected")
        }
    }
}

/// The huddle screen: everyone as tiles (their camera, or their initials), mute, camera, audio output,
/// chat, leave, and the web app for sharing your screen.
struct CallView: View {
    let space: Workspace
    @Environment(CallCoordinator.self) private var calls: CallCoordinator?
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let calls, let call = calls.current, call.space === space {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(space.huddleTitle(call.roomID)).font(.title3.bold()).foregroundStyle(Color.ink).lineLimit(2)
                    CallClock(call: call).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    status(call)
                }
                .accessibilityElement(children: .combine)
                if let problem = call.problem {
                    HStack(alignment: .top) {
                        WarningText(message: problem)
                        Spacer(minLength: 0)
                        Button { call.problem = nil } label: { Image(systemName: "xmark").frame(width: 32, height: 32) }
                            .accessibilityLabel("Dismiss")
                    }
                }
                CallStage(space: space, call: call, people: people(call))
                controls(calls, call)
                if let url = space.huddleURL(call.roomID) {
                    // Sharing this phone's screen stays in the web app.
                    Button("Open in browser to share your screen", systemImage: "safari") { openURL(url) }
                        .font(.subheadline)
                }
            }
            .padding()
        } else {
            ContentUnavailableView("Not in a huddle", systemImage: "headphones",
                                   description: Text("Join a huddle from its conversation."))
        }
    }

    @ViewBuilder private func controls(_ calls: CallCoordinator, _ call: HuddleCall) -> some View {
        let ready = call.phase == .connected
        HStack(alignment: .top, spacing: 4) {
            CallControl(call.muted ? "Unmute" : "Mute", systemImage: call.muted ? "mic.slash.fill" : "mic.fill") {
                Task { await calls.setMuted(!call.muted) }
            }
            if calls.camera.available() {
                CallControl(call.camera.on ? "Stop video" : "Video", systemImage: call.camera.on ? "video.fill" : "video.slash.fill",
                            selected: call.camera.on) {
                    Task { await calls.setCamera(!call.camera.on) }
                }
                .disabled(!ready)
                .accessibilityLabel(call.camera.on ? "Turn off camera" : "Turn on camera")
                if call.camera.on, calls.camera.flips() {
                    CallControl("Flip", systemImage: "arrow.triangle.2.circlepath.camera") {
                        Task { await calls.flipCamera() }
                    }
                    .accessibilityLabel("Switch camera")
                }
            }
            VStack(spacing: 4) {
                AudioRoutePicker().frame(width: 52, height: 52).background(Color.soft, in: Circle())
                Text("Audio").font(.caption2).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            if let notice = call.noticeID {
                CallControl("Chat", systemImage: "bubble.left.and.bubble.right") { space.openThread(notice, in: call.roomID) }
            }
            CallControl("Leave", systemImage: "phone.down.fill", role: .destructive) { Task { await calls.leave() } }
                .accessibilityLabel("Leave huddle")
        }
    }

    /// LiveKit's identities are user IDs. Before the room reports anyone, the notice's list.
    private func people(_ call: HuddleCall) -> [String] {
        let ids = call.participants.isEmpty ? call.notice?.huddleState?.activeIds ?? [] : call.participants
        var seen = Set<String>()
        return ids.filter { seen.insert($0).inserted }
    }

    /// In a direct message where nobody else has joined: "Calling Jamie…", "Jamie declined".
    @ViewBuilder private func status(_ call: HuddleCall) -> some View {
        if let room = space.room(call.roomID), room.isDM, let state = call.notice?.huddleState {
            let others = room.memberIds.filter { $0 != space.me.id }
            TimelineView(.periodic(from: .now, by: 1)) { context in
                if let text = state.callStatus(others: others, name: { space.name($0) }, now: context.date) {
                    Text(text).font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }
}

/// A round control with its label under it.
private struct CallControl: View {
    let title: String
    let systemImage: String
    var selected = false
    var role: ButtonRole?
    let action: () -> Void

    init(_ title: String, systemImage: String, selected: Bool = false, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.selected = selected
        self.role = role
        self.action = action
    }

    var body: some View {
        Button(role: role, action: action) {
            VStack(spacing: 4) {
                Image(systemName: systemImage).font(.title3)
                    .frame(width: 52, height: 52)
                    .foregroundStyle(role == .destructive || selected ? Color.onIris : Color.iris)
                    .background(role == .destructive ? Color.danger : selected ? Color.iris : Color.soft, in: Circle())
                Text(title).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.plain)
    }
}

/// Everyone in the huddle as tiles: a grid, or a shared screen in focus with a strip below it.
private struct CallStage: View {
    let space: Workspace
    let call: HuddleCall
    let people: [String]
    private let gap: CGFloat = 8

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            switch VideoStage(me: space.me.id, participants: people, feeds: call.feeds, wide: size.width > size.height) {
            case .focus(let focus, let strip):
                VStack(spacing: gap) {
                    CallTile(space: space, call: call, tile: focus)
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: gap) {
                            ForEach(strip) { CallTile(space: space, call: call, tile: $0).frame(width: 104) }
                        }
                    }
                    .frame(height: 132)
                }
            case .grid(let tiles, let columns, _, let scrolls):
                if scrolls {
                    // Tiles scrolled out of view disappear, and their video pauses.
                    let height = (size.height - gap * 2) / 3
                    ScrollView {
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: gap), count: columns), spacing: gap) {
                            ForEach(tiles) { CallTile(space: space, call: call, tile: $0).frame(height: height) }
                        }
                    }
                } else {
                    VStack(spacing: gap) {
                        ForEach(Array(stride(from: 0, to: tiles.count, by: columns)), id: \.self) { start in
                            // A last row with fewer tiles spreads them over its width.
                            HStack(spacing: gap) {
                                ForEach(tiles[start..<min(start + columns, tiles.count)]) { CallTile(space: space, call: call, tile: $0) }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Someone's camera, or their initials while it is off, or a shared screen; named in a corner. Video
/// shows only while the tile is on screen.
private struct CallTile: View {
    let space: Workspace
    let call: HuddleCall
    let tile: VideoTile
    @State private var onScreen = false

    var body: some View {
        let mine = tile.participant == space.me.id
        let name = mine ? "You" : space.name(tile.participant)
        let silent = !tile.screen && (mine ? call.muted : call.silent.contains(tile.participant))
        let speaking = !tile.screen && call.speaking.contains(tile.participant)
        let video = onScreen ? tile.feed.flatMap(call.view) : nil
        ZStack(alignment: .bottomLeading) {
            if let video, let feed = tile.feed {
                Color.black
                video.id(feed.id)
            } else {
                Color.soft
                GeometryReader { geometry in
                    let side = min(96, max(36, min(geometry.size.width, geometry.size.height) * 0.42))
                    Avatar(user: space.users[tile.participant]
                        ?? User(id: tile.participant, name: space.name(tile.participant), email: "", portrait: nil), size: side)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            HStack(spacing: 4) {
                if silent { Image(systemName: "mic.slash.fill").accessibilityLabel("Muted") }
                Text(tile.screen ? "\(name)’s screen" : name).lineLimit(1)
            }
            .font(.caption.weight(.semibold)).foregroundStyle(.white)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
            .padding(6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay {
            if speaking { RoundedRectangle(cornerRadius: 12).stroke(Color.iris, lineWidth: 3) }
        }
        .onAppear { onScreen = true }
        .onDisappear { onScreen = false }
        .accessibilityElement(children: .combine)
    }
}

/// The system picker for speaker, receiver, AirPods and car audio.
private struct AudioRoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.prioritizesVideoDevices = false
        picker.tintColor = UIColor(Color.iris)
        picker.accessibilityLabel = "Audio output"
        return picker
    }

    func updateUIView(_ picker: AVRoutePickerView, context: Context) {}
}
