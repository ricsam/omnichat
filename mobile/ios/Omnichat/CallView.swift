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
                            CallClock(call: call).font(.caption.monospacedDigit())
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

/// The huddle screen: who is in it, mute, audio output, chat, browser and leave.
struct CallView: View {
    let space: Workspace
    @Environment(CallCoordinator.self) private var calls: CallCoordinator?
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let calls, let call = calls.current, call.space === space {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(space.huddleTitle(call.roomID)).font(.title3.bold()).foregroundStyle(Color.ink)
                        CallClock(call: call).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                        status(call)
                    }
                    .padding(.vertical, 4)
                    .accessibilityElement(children: .combine)
                    if let problem = call.problem { WarningText(message: problem) }
                }
                Section("In the huddle") {
                    ForEach(people(call), id: \.self) { id in
                        HStack(spacing: 12) {
                            Avatar(user: space.users[id] ?? User(id: id, name: space.name(id), email: "", portrait: nil), size: 32)
                            Text(id == space.me.id ? "You" : space.name(id))
                            if id == space.me.id, call.muted {
                                Spacer()
                                Image(systemName: "mic.slash.fill").foregroundStyle(.secondary).accessibilityLabel("Muted")
                            }
                        }
                    }
                }
                Section {
                    Button(call.muted ? "Unmute" : "Mute", systemImage: call.muted ? "mic.slash.fill" : "mic.fill") {
                        Task { await calls.setMuted(!call.muted) }
                    }
                    HStack {
                        Label("Audio output", systemImage: "speaker.wave.2.fill")
                        Spacer()
                        AudioRoutePicker().frame(width: 44, height: 44)
                    }
                    if let notice = call.noticeID {
                        Button("Chat", systemImage: "bubble.left.and.bubble.right") {
                            space.openThread(notice, in: call.roomID)
                        }
                    }
                    if let url = space.huddleURL(call.roomID) {
                        Button("Open in browser for video", systemImage: "safari") { openURL(url) }
                    }
                    Button("Leave huddle", systemImage: "phone.down.fill", role: .destructive) {
                        Task { await calls.leave() }
                    }
                }
            }
        } else {
            ContentUnavailableView("Not in a huddle", systemImage: "headphones",
                                   description: Text("Join a huddle from its conversation."))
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
