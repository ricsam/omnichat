import SwiftUI

/// The quoted message, text field and send button of a conversation or thread composer.
struct ComposerField: View {
    @Binding var draft: Draft
    let placeholder: String
    let sending: Bool
    var typing: FocusState<Bool>.Binding
    let send: () -> Void

    var body: some View {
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
            TextField(placeholder, text: $draft.text, axis: .vertical)
                .lineLimit(1...7).focused(typing)
                .padding(.horizontal, 14).padding(.vertical, 11)
                .background(Color.soft, in: RoundedRectangle(cornerRadius: 18))
            Button(action: send) {
                if sending { ProgressView().frame(width: 44, height: 44) }
                else { Image(systemName: "arrow.up.circle.fill").font(.system(size: 38)).frame(width: 44, height: 44) }
            }
            .accessibilityLabel("Send message").disabled(sending || draft.text.trimmed.isEmpty)
        }
        .padding(.horizontal, 12)
    }
}
