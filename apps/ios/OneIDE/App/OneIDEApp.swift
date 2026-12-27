import SwiftUI

@main
struct OneIDEApp: App {
  @State private var computer = Computer.saved()
  var body: some Scene {
    WindowGroup {
      Group {
        if let computer {
          Workspace(computer: computer) { self.computer = nil }
        } else {
          PairingView { computer = $0 }
        }
      }.environment(\.locale, Preferences.shared.locale).tint(.ink)
        .preferredColorScheme(Preferences.shared.appearance.scheme)
    }
  }
}
