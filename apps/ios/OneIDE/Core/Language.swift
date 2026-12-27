import SwiftUI

enum Language: String {
  case chinese = "zh-Hans"
  case english = "en"

  static var saved: Language {
    if let value = UserDefaults.standard.string(forKey: "language"),
      let saved = Self(rawValue: value)
    {
      return saved
    }
    return Locale.preferredLanguages.first?.hasPrefix("zh") == true ? .chinese : .english
  }

  private struct Catalog: Decodable {
    let messages, errors: [String: String]
  }
  private struct ErrorPattern {
    let regex: NSRegularExpression
    let format: String
    let nested: Bool
  }

  private static let catalog: Catalog = {
    guard let url = Bundle.main.url(forResource: "en", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let messages = try? JSONDecoder().decode(Catalog.self, from: data)
    else {
      assertionFailure("Missing English translations")
      return Catalog(messages: [:], errors: [:])
    }
    return messages
  }()

  private static let errorPatterns: [ErrorPattern] = catalog.errors.compactMap { key, format in
    let pattern = key.components(separatedBy: "%@").map(NSRegularExpression.escapedPattern(for:))
      .joined(separator: "(.+?)")
    guard
      let regex = try? NSRegularExpression(
        pattern: "^" + pattern + "$", options: .dotMatchesLineSeparators)
    else { return nil }
    return ErrorPattern(regex: regex, format: format, nested: key.hasSuffix("：%@"))
  }

  func text(_ key: String) -> String {
    self == .english ? Self.catalog.messages[key] ?? key : key
  }

  func diagnostic(_ message: String) -> String {
    guard self == .english else { return message }
    if let translated = Self.catalog.messages[message] { return translated }
    let fullRange = NSRange(message.startIndex..., in: message)
    for item in Self.errorPatterns {
      guard let match = item.regex.firstMatch(in: message, range: fullRange) else { continue }
      var args = (1..<match.numberOfRanges).map {
        (message as NSString).substring(with: match.range(at: $0))
      }
      if item.nested, let reason = args.last { args[args.count - 1] = diagnostic(reason) }
      return String(format: item.format, arguments: args)
    }
    return message
  }
}

@MainActor @Observable final class Preferences {
  static let shared = Preferences()
  var language = Language.saved {
    didSet { UserDefaults.standard.set(language.rawValue, forKey: "language") }
  }
  var appearance =
    Appearance(rawValue: UserDefaults.standard.string(forKey: "appearance") ?? "") ?? .system
  {
    didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "appearance") }
  }
  var locale: Locale { Locale(identifier: language.rawValue) }
}

@MainActor func tr(_ key: String, _ args: Any...) -> String {
  let text = Preferences.shared.language.text(key)
  return args.isEmpty ? text : String(format: text, arguments: args.map { String(describing: $0) })
}

struct LanguagePicker: View {
  var body: some View {
    @Bindable var preferences = Preferences.shared
    Picker(tr("语言"), selection: $preferences.language) {
      Text(verbatim: "中文").tag(Language.chinese)
      Text(verbatim: "English").tag(Language.english)
    }
  }
}

enum Appearance: String, CaseIterable {
  case system, light, dark
  var scheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }
}

struct AppearancePicker: View {
  var body: some View {
    @Bindable var preferences = Preferences.shared
    Picker(tr("外观"), selection: $preferences.appearance) {
      Text(tr("跟随系统")).tag(Appearance.system)
      Text(tr("浅色")).tag(Appearance.light)
      Text(tr("深色")).tag(Appearance.dark)
    }
  }
}
