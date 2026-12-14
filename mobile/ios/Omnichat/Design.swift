import SwiftUI

extension Color {
    private static func rgb(_ value: UInt) -> UIColor {
        UIColor(red: CGFloat(value >> 16) / 255, green: CGFloat(value >> 8 & 255) / 255,
                blue: CGFloat(value & 255) / 255, alpha: 1)
    }

    init(_ light: UInt, dark: UInt? = nil) {
        self.init(uiColor: UIColor { style in
            Self.rgb(style.userInterfaceStyle == .dark ? (dark ?? light) : light)
        })
    }

    static let iris = Color(0x6045E8, dark: 0xAA9BFF)
    static let onIris = Color(0xFFFFFF, dark: 0x1C133D)
    static let ink = Color(0x1B1B32, dark: 0xF4F3FF)
    static let rail = Color(0xF6F6FB, dark: 0x13131E)
    static let card = Color(0xFFFFFF, dark: 0x222232)
    static let soft = Color(0xF3F4F9, dark: 0x28283A)
    static let selected = Color(0xEAE7FF, dark: 0x342D5C)
    static let danger = Color(0xBA3145, dark: 0xFF97AA)
}

struct Avatar: View {
    let user: User
    var size: CGFloat = 40

    var body: some View {
        Group {
            if let portrait = user.portrait, (1...6).contains(portrait) {
                Image("Portrait\(portrait)").resizable()
            } else {
                let letters = user.name.split(whereSeparator: \.isWhitespace).prefix(2).compactMap(\.first)
                let colors: [UInt] = [0xDED6FF, 0xBDEBDC, 0xFFD7BC, 0xCDE4FC, 0xFFD0DA]
                let hash = user.name.utf16.reduce(0) { $0 + Int($1) }
                Text(String(letters).uppercased())
                    .font(.system(size: size * 0.36, weight: .semibold))
                    .foregroundStyle(Color(0x1B1B32))
                    .frame(width: size, height: size)
                    .background(Color(colors[hash % colors.count]))
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

struct WarningText: View {
    let message: String
    var body: some View {
        Label(message, systemImage: "exclamationmark.triangle")
            .font(.callout).foregroundStyle(Color.danger)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct ActionStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline).frame(maxWidth: .infinity, minHeight: 50)
            .foregroundStyle(Color.onIris)
            .background(Color.iris, in: RoundedRectangle(cornerRadius: 12))
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
    }
}
