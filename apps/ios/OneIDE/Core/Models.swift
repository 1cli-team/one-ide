import SwiftUI

private func canonicalAgentName(_ raw: String) -> String {
  switch raw {
  case "AGY": "Antigravity"
  case "Cursor": "Grok Build"
  default: raw
  }
}

@MainActor func agentDisplayName(_ raw: String) -> String {
  raw == "我" ? tr("我") : canonicalAgentName(raw)
}

func agentLogoName(_ raw: String) -> String {
  switch raw {
  case "AGY": "antigravity"
  case "Cursor": "grok"
  default: raw.lowercased()
  }
}

struct Project: Decodable, Identifiable, Equatable {
  let id, name, path: String
  let total, active, resting, archived: Int
  let running: Bool?
}

struct Agent: Decodable, Identifiable, Equatable {
  let name, version: String
  let installing, loggingIn: Bool
  var id: String { name }
  var label: String { canonicalAgentName(name) }
  var ready: Bool { !version.isEmpty && !installing && !loggingIn }
}

struct Approval: Decodable, Equatable {
  struct Option: Decodable, Equatable { let name, optionId, kind: String }
  let id, title: String
  let options: [Option]
}

struct GoalOKR: Decodable, Equatable {
  struct RecentFailures: Decodable, Equatable {
    let count, turn: Int
  }
  struct Summary: Decodable, Equatable {
    let progress, decision, nextFocus: String
    let version, turn, updatedAt: Int
  }
  struct Result: Decodable, Equatable, Identifiable {
    let key, description, progress, target, status: String
    let version, turn, updatedAt: Int
    var id: String { key }
    var measurement: String { target.isEmpty ? progress : "\(progress) / \(target)" }
    var commentTarget: OKRTarget {
      OKRTarget(
        kind: "keyResult", key: key, version: version, text: description + " — " + measurement,
        status: status)
    }
  }
  let recentFailures: RecentFailures?
  let summaryNeedsReview: Bool?
  let summary: Summary?
  let keyResults: [Result]

  func currentTarget(for target: OKRTarget) -> OKRTarget? {
    if target.kind == "keyResult" {
      return keyResults.first { $0.key == target.key }?.commentTarget
    }
    guard let summary, target.kind == "summary" else { return nil }
    let text: String
    switch target.key {
    case "progress": text = summary.progress
    case "decision": text = summary.decision
    case "nextFocus": text = summary.nextFocus
    default: return nil
    }
    guard !text.isEmpty else { return nil }
    return OKRTarget(kind: target.kind, key: target.key, version: summary.version, text: text)
  }
}

struct OKRTarget: Codable, Equatable, Identifiable, Sendable {
  let kind, key: String
  let version: Int
  let text: String
  var status: String?
  var id: String { "okr-\(kind)-\(key)" }
  @MainActor var label: String {
    switch status ?? key {
    case "progress": tr("进展")
    case "decision": tr("取舍")
    case "nextFocus": tr("下一步")
    case "at_risk": tr("有风险")
    case "achieved": tr("已达标")
    default: tr("推进中")
    }
  }
  // Sorting by risk can change a row's position. Keep its key out of the saved text.
  func needsKey(in board: GoalOKR?) -> Bool {
    guard kind == "keyResult", let board else { return false }
    guard let row = board.keyResults.first(where: { $0.key == key }) else { return true }
    // A name can contain the quote separator, so "A" and "A — B" can match the same quote.
    let prefix = row.description + " — "
    guard text.hasPrefix(prefix) else { return true }
    return board.keyResults.contains { result in
      guard result.key != key else { return false }
      let other = result.description + " — "
      return prefix.hasPrefix(other) || other.hasPrefix(prefix)
    }
  }

  @MainActor func citation(in board: GoalOKR?) -> String {
    let prefix = needsKey(in: board) ? key + " · " : ""
    return prefix + label + (Preferences.shared.language == .english ? " · " : "　") + text
  }

  func pointsToPreviousSummary(in board: GoalOKR?) -> Bool {
    kind == "summary" && board?.summaryNeedsReview == true
  }

  // An older saved quote can differ from the summary currently awaiting review.
  func matchesPreviousSummary(in board: GoalOKR?) -> Bool {
    pointsToPreviousSummary(in: board) && board?.currentTarget(for: self)?.text == text
  }

  @MainActor func commentCitation(in board: GoalOKR?) -> String {
    let prefix = matchesPreviousSummary(in: board) ? tr("上次摘要") + " · " : ""
    return prefix + citation(in: board)
  }
}

struct GoalArtifact: Decodable, Identifiable, Equatable, Hashable {
  let goal, path, title, summary, kind: String
  let turn: Int
  let created, updatedAt: TimeInterval
  var id: String { goal + ":" + path }
  var fileName: String { (path as NSString).lastPathComponent }
  var fileMark: String { fileMarkForName(fileName) }
}

struct ProjectFileMeta: Decodable, Equatable {
  let name, path, mime, kind: String
  let size: Int
  let text: Bool
  let modTime: TimeInterval
}

struct Goal: Decodable, Identifiable, Equatable {
  var okr: GoalOKR?
  var artifacts: [GoalArtifact]?
  enum StateKind { case waiting, running, active, resting, archived, failed }
  let id, project, title, agent, status, error: String
  let created: TimeInterval
  // Full records are fetched only when opening a project or goal.
  let prompt, session, reminder: String?
  let busy: Bool?
  let approval: Approval?
  let minutes: Int
  let next: TimeInterval?
  let execution: Execution?
  let attachments: [Attachment]?
  var label: String { canonicalAgentName(agent) }
  var modelName: String? { execution?.options?["model"] }
  var isActive: Bool { status == "active" }
  var isResting: Bool { status == "resting" }
  var isArchived: Bool { status == "archived" }
  var scheduled: Bool { isActive && ((next ?? 0) > 0 || busy == true) }
  var hasSession: Bool { !(session ?? "").isEmpty }
  var stateKind: StateKind {
    if approval != nil { return .waiting }
    if busy == true { return .running }
    if isArchived { return .archived }
    if !error.isEmpty { return .failed }
    if isActive { return .active }
    return .resting
  }
  @MainActor var stateLabel: String {
    switch stateKind {
    case .waiting: tr("等待授权")
    case .running: tr("运行中")
    case .active: tr("空闲中")
    case .resting: tr("已暂停")
    case .archived: tr("已归档")
    case .failed: isActive ? tr("上轮异常") : tr("失败")
    }
  }
  var stateTone: Color {
    switch stateKind {
    case .waiting: .warning
    case .running: .brand
    case .active: .success
    case .failed: .danger
    case .resting, .archived: .inkTertiary
    }
  }
}

private func cleanSummaryLine(_ text: String) -> String? {
  for raw in text.split(whereSeparator: \.isNewline) {
    let line = raw.trimmingCharacters(in: .whitespaces)
    if line.isEmpty { continue }
    var cleaned = line.trimmingCharacters(in: CharacterSet(charactersIn: "#*>- "))
    cleaned = cleaned.replacingOccurrences(of: "**", with: "").replacingOccurrences(
      of: "`", with: ""
    ).trimmingCharacters(in: .whitespaces)
    if !cleaned.isEmpty { return cleaned }
  }
  return nil
}

@MainActor func formatElapsed(_ ms: Int, compact: Bool = false) -> String {
  if compact {
    let seconds = ms / 1000
    if seconds < 1 { return ms > 0 ? tr("%@ 秒", "<1") : tr("%@ 秒", 0) }
    if seconds < 60 { return tr("%@ 秒", seconds) }
    if seconds < 3600 { return tr("%@ 分 %@ 秒", seconds / 60, seconds % 60) }
    return tr("%@ 小时 %@ 分", seconds / 3600, seconds / 60 % 60)
  }
  switch ms {
  case 3_600_000...: return tr("%@ 小时 %@ 分", ms / 3_600_000, ms / 60_000 % 60)
  case 60_000...: return tr("%@ 分 %@ 秒", ms / 60_000, ms / 1000 % 60)
  case 1000...:
    return tr(
      "%@ 秒",
      (Double(ms) / 1000).formatted(
        .number.precision(.fractionLength(0...2)).locale(Preferences.shared.locale)))
  case 1...: return tr("%@ 毫秒", ms)
  default: return ""
  }
}

private func format24Hour(_ date: Date, includeSeconds: Bool, calendar: Calendar) -> String {
  let comps = calendar.dateComponents([.hour, .minute, .second], from: date)
  if includeSeconds {
    return String(
      format: "%02d:%02d:%02d", comps.hour ?? 0, comps.minute ?? 0, comps.second ?? 0)
  }
  return String(format: "%02d:%02d", comps.hour ?? 0, comps.minute ?? 0)
}

// A snapshot can stay unchanged across midnight. Share one local day across
// reminder, history and discussion labels, including lazily rendered rows.
struct LocalDay: Equatable {
  let calendar: Calendar
  let start: Date
  let end: Date

  init(now: Date = .now, calendar: Calendar = .current) {
    self.calendar = calendar
    start = calendar.startOfDay(for: now)
    end = calendar.dateInterval(of: .day, for: now)?.end ?? start.addingTimeInterval(86_400)
  }

  func contains(_ date: Date) -> Bool { start <= date && date < end }
  func isYesterday(_ date: Date) -> Bool {
    calendar.isDate(date, inSameDayAs: start.addingTimeInterval(-1))
  }

  @MainActor func dateLabel(_ date: Date) -> String {
    // Format in the same zone that assigned the history bucket.
    var style = Date.FormatStyle.dateTime.month().day().locale(Preferences.shared.locale)
    if !calendar.isDate(date, equalTo: start, toGranularity: .year) { style = style.year() }
    style.calendar = calendar
    style.timeZone = calendar.timeZone
    return date.formatted(style)
  }
}

@MainActor func formatDayHeading(_ date: Date, today: LocalDay) -> String {
  if today.contains(date) { return tr("今天") }
  if today.isYesterday(date) { return tr("昨天") }
  return today.dateLabel(date)
}

@MainActor func formatTimestamp(_ date: Date, future: Bool = false, today: LocalDay = LocalDay())
  -> String
{
  if today.contains(date) {
    return format24Hour(date, includeSeconds: !future, calendar: today.calendar)
  }
  let hhmm = format24Hour(date, includeSeconds: false, calendar: today.calendar)
  if future && today.calendar.isDate(date, inSameDayAs: today.end) {
    return tr("明天 %@", hhmm)
  }
  if today.isYesterday(date) {
    return tr("昨天 %@", hhmm)
  }
  return "\(today.dateLabel(date)) \(hhmm)"
}

struct TurnEvent: Decodable, Identifiable, Equatable {
  let id, goal, kind, text: String
  let turn: Int
  let created: Int

  @MainActor var kindLabel: String {
    switch kind {
    case "judgment": tr("判断")
    case "decision": tr("选择")
    case "summary": tr("总结")
    default: tr("行为")
    }
  }

  var isSummary: Bool { kind == "summary" }

  @MainActor func clockText(today: LocalDay) -> String {
    formatTimestamp(Date(timeIntervalSince1970: Double(created) / 1000), today: today)
  }
}

struct ExecutionTurn: Decodable, Identifiable, Equatable {
  let id, goal, source, status, prompt, body, error: String
  let turn: Int
  let created: TimeInterval
  let callCount: Int
  let started: Int
  let ended: Int?
  let commentId: String?
  let events: [TurnEvent]?

  var timestamp: TimeInterval { Double(started) / 1000 }
  func clockText(calendar: Calendar) -> String {
    format24Hour(Date(timeIntervalSince1970: timestamp), includeSeconds: true, calendar: calendar)
  }
  var elapsedMs: Int? {
    guard let ended, ended > started else { return nil }
    return ended - started
  }
  @MainActor var elapsedText: String? {
    guard let ms = elapsedMs else { return nil }
    let text = formatElapsed(ms)
    return text.isEmpty ? nil : text
  }
  @MainActor var sourceLabel: String {
    switch source {
    case "goal": tr("手动执行")
    case "reminder": tr("定时触发")
    default: tr("评论触发")
    }
  }
  @MainActor var title: String {
    tr("第 %@ 轮", turn) + " " + sourceLabel
  }
  @MainActor var outcome: String {
    switch status {
    case "completed": tr("已结束")
    case "failed": tr("失败")
    case "interrupted": tr("已中断")
    default: tr("运行中")
    }
  }
  @MainActor var preview: String {
    let list = events ?? []
    if let summary = list.last(where: {
      $0.isSummary && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }) {
      return summary.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let latest = list.last(where: {
      !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }) {
      return latest.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if source == "comment", let line = cleanSummaryLine(prompt) {
      return line
    }
    return sourceLabel
  }
  var tone: Color {
    switch status {
    case "failed": .danger
    case "in_progress": .brand
    case "completed": .success
    default: .inkSecondary
    }
  }
}

struct Attachment: Decodable, Identifiable, Equatable {
  let id, mime: String
  let name: String?
  let size: Int

  var displayName: String {
    let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? id : trimmed
  }

  var isImage: Bool {
    ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime)
  }

  var formattedSize: String {
    formatByteCount(size)
  }

  var fileMark: String {
    fileMarkForName(displayName)
  }
}

struct FileUpload: Encodable, Sendable {
  let name: String
  let mime: String
  let data: String
}

struct WorkspaceFile: Decodable, Identifiable, Hashable {
  let path, name, dir: String
  let folder: Bool
  var id: String { path }
  var fileMark: String { fileMarkForName(name) }
}

struct WorkspaceFileSearch: Decodable {
  let items: [WorkspaceFile]
  let truncated: Bool
}

private let sharedFileFormats: [String: String] = {
  guard let url = Bundle.main.url(forResource: "file-formats", withExtension: "json"),
    let data = try? Data(contentsOf: url),
    let formats = try? JSONDecoder().decode([String: [String]].self, from: data)
  else { return [:] }
  var map: [String: String] = [:]
  for (format, extensions) in formats {
    for ext in extensions { map[ext] = format + "-file" }
  }
  return map
}()

func fileMarkForName(_ name: String) -> String {
  sharedFileFormats[(name as NSString).pathExtension.lowercased()] ?? "file"
}

func formatByteCount(_ bytes: Int) -> String {
  if bytes >= 1_048_576 {
    return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
  }
  if bytes >= 1024 {
    return "\(max(1, Int((Double(bytes) / 1024.0).rounded()))) KB"
  }
  return "\(bytes) B"
}

struct Entry: Decodable, Identifiable, Equatable {
  var okrTarget: OKRTarget?
  let id, goal, author, body: String
  let created: TimeInterval
  let turnId: String?
  var quote: String? = nil
  var thread, delivery: String?
  var resolved: Int?
  var attachments: [Attachment]?
}

struct Execution: Codable, Equatable, Sendable {
  var cwd: String?
  var options: [String: String]?
}

struct MobileAccess: Decodable, Equatable {
  let root: String
  let commands: Bool
  let revision: String?
}

struct Snapshot: Decodable, Equatable {
  let projects: [Project]
  let project: String
  let goals: [Goal]
  let turns: [ExecutionTurn]
  let comments: [Entry]
  let agents: [Agent]
  let mobile: MobileAccess?
}
