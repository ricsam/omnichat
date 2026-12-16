import SwiftUI

struct NewConversation: View {
    let space: Workspace
    @State private var name = ""
    @State private var privateChannel = false
    @State private var channel = false
    @State private var members = Set<String>()
    @State private var filter = ""
    @State private var busy = false

    /// A channel, where I may create one in the current workspace.
    private var creatingChannel: Bool { channel && space.canCreateChannel }

    private var people: [User] {
        space.members.filter { user in
            if creatingChannel && user.id == space.me.id { return false }
            let label = user.id == space.me.id ? "\(user.name) (you)" : user.name
            return filter.isEmpty || label.localizedCaseInsensitiveContains(filter)
                || user.email.localizedCaseInsensitiveContains(filter)
        }.sorted { a, b in
            if a.id != b.id {
                if a.id == space.me.id { return true }
                if b.id == space.me.id { return false }
            }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
    }

    /// Servers with workspaces name channels like Slack: the name shows that way as it's typed.
    private var channelName: Binding<String> {
        Binding(get: { name }, set: { name = space.teams == nil ? $0 : Self.channelName($0) })
    }

    var body: some View {
        Form {
            if space.canCreateChannel {
                Picker("Type", selection: $channel) {
                    Text("Direct message").tag(false)
                    Text("Channel").tag(true)
                }.pickerStyle(.segmented)
            }
            if creatingChannel {
                Section {
                    TextField("Channel name", text: channelName)
                        .textInputAutocapitalization(space.teams == nil ? .sentences : .never)
                        .autocorrectionDisabled()
                    Toggle("Private channel", isOn: $privateChannel)
                }
            }
            Section("People · \(members.count) selected") {
                TextField("Find people", text: $filter).autocorrectionDisabled()
                ForEach(people) { user in
                    Button {
                        if members.contains(user.id) { members.remove(user.id) }
                        else if user.id == space.me.id || members.subtracting([space.me.id]).count < 49 {
                            members.insert(user.id)
                        }
                    } label: {
                        HStack {
                            Avatar(user: user)
                            VStack(alignment: .leading) {
                                Text(user.id == space.me.id ? "\(user.name) (you)" : user.name)
                                    .foregroundStyle(Color.ink)
                                Text(user.email).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Image(systemName: members.contains(user.id) ? "checkmark.circle.fill" : "circle")
                        }
                    }
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button(creatingChannel ? "Create" : "Chat") { Task { await create() } }
                    .disabled(creatingChannel ? name.trimmed.isEmpty : members.isEmpty)
            }
        }
        .onChange(of: channel) { _, isChannel in
            if isChannel { members.remove(space.me.id) }
        }
        .disabled(busy)
    }

    private func create() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let room: Conversation
            if creatingChannel {
                room = try await space.createChannel(name.trimmed, private: privateChannel, members: Array(members))
            } else {
                room = try await space.startDM(with: Array(members))
            }
            if space.panel == .compose { space.join(room) }
        } catch { space.notice = error.localizedDescription }
    }

    /// What someone types as a channel name, the way the web client shows it (`channelNameInput` in
    /// shared/channels.ts): lowercase, whitespace as hyphens, without the characters the server drops,
    /// and at most 80 characters.
    static func channelName(_ text: String) -> String {
        var name = String.UnicodeScalarView()
        for scalar in text.lowercased().unicodeScalars where name.count < 80 {
            if scalar.properties.isWhitespace { name.append("-") }
            else if allowedInChannelNames(scalar) { name.append(scalar) }
        }
        return String(name)
    }

    /// Lowercase and other letters, combining marks, digits, hyphens and underscores.
    private static func allowedInChannelNames(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .lowercaseLetter, .otherLetter, .modifierLetter, .nonspacingMark, .spacingMark, .enclosingMark,
             .decimalNumber: true
        default: scalar == "_" || scalar == "-"
        }
    }
}
