import SwiftUI

/// The wording of a huddle notice, as in the web client's `HuddleNotice` and `huddle-state`.
extension HuddleState {
    /// "Jamie Chen", "Jamie Chen and you", "Jamie, Sam and 2 others".
    static func nameList(_ ids: [String], name: (String) -> String, me: String) -> String {
        var names = ids.filter { $0 != me }.map(name)
        if ids.contains(me) { names.append("you") }
        let text = switch names.count {
        case ...2: names.joined(separator: " and ")
        case 3: "\(names[0]), \(names[1]) and \(names[2])"
        default: "\(names[0]), \(names[1]) and \(names.count - 2) others"
        }
        return text.prefix(1).uppercased() + String(text.dropFirst())
    }

    /// How long an ended huddle lasted, or nil while live or when unknown.
    var length: String? {
        guard let endedAt, let end = endedAt.apiDate, let start = startedAt.apiDate else { return nil }
        // Whole milliseconds, like the web client's Date.parse.
        let milliseconds = Int((end.timeIntervalSince1970 * 1000).rounded())
            - Int((start.timeIntervalSince1970 * 1000).rounded())
        // Older huddles end when they start: their length is unknown.
        guard milliseconds > 0 else { return nil }
        let minutes = (milliseconds + 30_000) / 60_000
        if minutes < 1 { return "less than a minute" }
        if minutes < 60 { return "\(minutes) min" }
        return minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60) min"
    }

    var title: String { live ? "Huddle in progress" : "Huddle ended" }

    /// Who the card shows: those in the huddle while live, else everyone who joined.
    var people: [String] { live ? activeIds : participantIds }

    /// "Lasted 5 min · Jamie and you", or while live "Jamie is in the huddle".
    func summary(name: (String) -> String, me: String) -> String {
        var parts: [String] = []
        if let length { parts.append("Lasted \(length)") }
        let ids = people
        if !ids.isEmpty {
            let list = Self.nameList(ids, name: name, me: me)
            parts.append(live ? "\(list) \(ids.count == 1 && ids[0] != me ? "is" : "are") in the huddle" : list)
        }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    func declined(name: (String) -> String, me: String) -> String? {
        declinedIds.isEmpty ? nil : "\(Self.nameList(declinedIds, name: name, me: me)) declined"
    }

    /// The Chat button: the huddle chat is the notice's thread.
    static func chatLabel(_ count: Int) -> String {
        count > 0 ? "\(count) \(count == 1 ? "message" : "messages")" : "Chat"
    }

    /// Clock-style time since a huddle started, such as 4:05 or 1:02:09.
    static func elapsed(since startedAt: String, now: Date) -> String {
        let start = startedAt.apiDate ?? now
        let seconds = max(0, Int(now.timeIntervalSince(start).rounded(.down)))
        let minutes = seconds / 60 % 60, hours = seconds / 3600
        let clock = hours > 0 ? "\(hours):\(String(format: "%02d", minutes))" : "\(minutes)"
        return "\(clock):\(String(format: "%02d", seconds % 60))"
    }

    /// What the caller sees while nobody else has joined a direct message huddle: "Calling Jamie…",
    /// "Jamie declined" or "Jamie didn't answer". `others` are the conversation's other members.
    func callStatus(others: [String], name: (String) -> String, now: Date) -> String? {
        guard live, !others.isEmpty, !others.contains(where: activeIds.contains) else { return nil }
        func list(_ ids: [String]) -> String { Self.nameList(ids, name: name, me: "") }
        let waiting = others.filter { !declinedIds.contains($0) }
        if waiting.isEmpty { return "\(list(others)) declined" }
        let ringing = startedAt.apiDate.map { now.timeIntervalSince($0) < Ringing.timeout } ?? false
        let declined = others.filter(declinedIds.contains)
        let prefix = declined.isEmpty ? "" : "\(list(declined)) declined. "
        return ringing ? "\(prefix)Calling \(list(waiting))…" : "\(prefix)\(list(waiting)) didn't answer"
    }
}

/// A huddle notice: live while anyone is in it, then a record of who joined and for how long.
struct HuddleCard: View {
    let space: Workspace
    let message: Message
    let state: HuddleState
    /// Opens the huddle chat; nil inside that thread.
    let chat: (() -> Void)?
    @Environment(CallCoordinator.self) private var calls: CallCoordinator?
    @Environment(\.openURL) private var openURL

    private var count: Int { message.replyCount ?? 0 }
    /// Joining needs a live huddle on a server with calls, in a conversation that isn't archived.
    private var joinable: Bool {
        state.live && space.config.callsEnabled == true && space.room(message.conversationId)?.isArchived != true
    }
    /// This phone is in the huddle.
    private var here: Bool { calls?.isIn(message.conversationId, of: space) == true }

    var body: some View {
        let me = space.me.id
        let summary = state.summary(name: { space.name($0) }, me: me)
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "headphones")
                    .font(.headline)
                    .foregroundStyle(state.live ? Color.onIris : .iris)
                    .frame(width: 36, height: 36)
                    .background(state.live ? Color.iris : .selected, in: RoundedRectangle(cornerRadius: 10))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(state.title).font(.subheadline.bold()).foregroundStyle(Color.ink)
                    if !summary.isEmpty {
                        Text(summary).font(.footnote).foregroundStyle(.secondary)
                    }
                    if let declined = state.declined(name: { space.name($0) }, me: me) {
                        Text(declined).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                faces
            }
            if joinable || (chat != nil && (state.live || count > 0)) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { actions }
                    VStack(alignment: .leading, spacing: 8) { actions }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(state.live ? Color.selected : .soft, in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(state.title)
    }

    @ViewBuilder private var faces: some View {
        let ids = state.people
        if !ids.isEmpty {
            HStack(spacing: -8) {
                ForEach(Array(ids.prefix(4).enumerated()), id: \.offset) { _, id in
                    Avatar(user: space.users[id] ?? User(id: id, name: space.name(id), email: "", portrait: nil), size: 28)
                        .overlay(Circle().stroke(Color.card, lineWidth: 2))
                }
                if ids.count > 4 {
                    Text("+\(ids.count - 4)").font(.caption.bold()).foregroundStyle(.secondary).padding(.leading, 12)
                }
            }
            .accessibilityHidden(true)
        }
    }

    @ViewBuilder private var actions: some View {
        if joinable, let calls {
            if here {
                Button { Task { await calls.leave() } } label: {
                    Label("Leave", systemImage: "phone.down.fill").font(.subheadline.bold())
                        .foregroundStyle(Color.onIris)
                }
                .buttonStyle(.borderedProminent).tint(Color.danger)
                .accessibilityHint("Leaves the huddle on this phone")
            } else {
                Button { Task { await calls.join(message.conversationId, in: space) } } label: {
                    Label("Join", systemImage: "headphones").font(.subheadline.bold())
                        .foregroundStyle(Color.onIris)
                }
                .buttonStyle(.borderedProminent).tint(Color.iris)
                .accessibilityHint("Joins the huddle on this phone, with your microphone on and your camera off")
            }
        }
        if joinable, let url = space.huddleURL(message.conversationId) {
            Button { openURL(url) } label: {
                Label("Open in browser", systemImage: "safari").font(.subheadline.bold())
            }
            .buttonStyle(.bordered)
            .accessibilityHint("Opens the huddle in your web browser, to share your screen")
        }
        if let chat, state.live || count > 0 {
            Button(action: chat) {
                Label(HuddleState.chatLabel(count), systemImage: "bubble.left.and.bubble.right").font(.subheadline.bold())
            }
            .buttonStyle(.bordered)
            .accessibilityHint("Opens the huddle chat")
        }
    }
}
