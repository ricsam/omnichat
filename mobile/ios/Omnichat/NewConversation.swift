import SwiftUI

struct NewConversation: View {
    let space: Workspace
    @State private var name = ""
    @State private var privateChannel = false
    @State private var channel = false
    @State private var members = Set<String>()
    @State private var filter = ""
    @State private var busy = false

    private var people: [User] {
        space.users.values.filter { user in
            if channel && user.id == space.me.id { return false }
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

    var body: some View {
        Form {
            Picker("Type", selection: $channel) {
                Text("Direct message").tag(false)
                Text("Channel").tag(true)
            }.pickerStyle(.segmented)
            if channel {
                Section {
                    TextField("Channel name", text: $name)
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
                Button(channel ? "Create" : "Chat") { Task { await create() } }
                    .disabled(channel ? name.trimmed.isEmpty : members.isEmpty)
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
            struct Channel: Encodable { let name: String; let `private`: Bool; let memberIds: [String] }
            let response: RoomResult
            if channel {
                let body = Channel(name: name.trimmed, private: privateChannel, memberIds: Array(members))
                response = try await space.api.mutate(RoomResult.self, "POST", "/conversations", body)
            } else {
                response = try await space.api.mutate(RoomResult.self, "POST", "/dms", ["userIds": Array(members)])
            }
            if space.panel == .compose { space.join(response.conversation) }
        } catch { space.notice = error.localizedDescription }
    }
}
