import SwiftUI

/// The text field and send button of a conversation or thread composer.
struct ComposerField: View {
    @Binding var draft: Draft
    let placeholder: String
    let sending: Bool
    let send: () -> Void

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $draft.text, axis: .vertical)
                .lineLimit(1...7)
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
