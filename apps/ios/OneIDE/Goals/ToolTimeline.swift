import SwiftUI
import UIKit

private struct TraceResponse: Decodable {
  let now: Int
  let turns: [TraceTurn]
}

private struct TraceTurn: Decodable, Identifiable {
  let id, source, status: String
  let number, started: Int
  let ended: Int?
  let steps: [TraceStep]
}

private struct TraceStep: Decodable, Identifiable, Equatable {
  let id, seq, started: Int
  let ended: Int?
  let kind, call, name, title, toolKind, status, summary, input, output: String

  var isLive: Bool { status == "pending" || status == "in_progress" }
  var hasDetail: Bool { !input.isEmpty || !output.isEmpty }
  func durationMs(now: Int) -> Int? {
    if let ended { return max(0, ended - started) }
    if isLive { return max(0, now - started) }
    return nil
  }
}

private enum ActionCategory {
  case run, read, edit, delete, search, fetch, record, memory, other
}

private struct ToolMeta {
  let category: ActionCategory
  let verb: String
  let rawName: String
}

private enum ProcessBlock: Identifiable {
  case thought(TraceStep)
  case message(TraceStep)
  case tools(id: String, steps: [TraceStep])

  var id: String {
    switch self {
    case .thought(let s): "thought-\(s.id)"
    case .message(let s): "message-\(s.id)"
    case .tools(let id, _): id
    }
  }
}

private struct DiffEntry: Identifiable {
  let id: Int
  let path: String
  let oldText: String?
  let newText: String
}

private struct DiffLine: Identifiable {
  enum Kind { case ctx, add, del }
  let id: Int
  let kind: Kind
  let text: String
}

private struct PreviewField: Identifiable {
  enum Kind { case text, code, muted, error }
  let id: String
  let label: String
  let value: String
  let kind: Kind
  let tailLines: Int?
  let headLines: Int?
}

private func normalizeRawToolName(_ name: String, _ title: String, _ toolKind: String) -> String {
  let raw =
    [name, title, toolKind].first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
  if raw.hasPrefix("mcp__") {
    let rest = String(raw.dropFirst(5))
    if let range = rest.range(of: "__") {
      return "\(rest[..<range.lowerBound])/\(rest[range.upperBound...])"
    }
  }
  return raw
}

@MainActor private func classifyTool(_ step: TraceStep) -> ToolMeta {
  let rawName = normalizeRawToolName(step.name, step.title, step.toolKind)
  let low = (step.name + " " + step.title).lowercased()
  let kind = step.toolKind.lowercased()

  if low.contains("record_event") || low.contains("add_comment")
    || low.contains("upsert_key_result") || low.contains("set_goal_summary")
  {
    return ToolMeta(category: .record, verb: tr("记录"), rawName: rawName)
  }
  if low.contains("memory_recall") || low.contains("memory_remember")
    || low.contains("memory_forget") || low.contains("memoryh")
  {
    return ToolMeta(category: .memory, verb: tr("记忆"), rawName: rawName)
  }
  if low.contains("get_goal") {
    return ToolMeta(category: .read, verb: tr("查询"), rawName: rawName)
  }
  if kind == "execute" || low.contains("exec") || low.contains("bash") || low.contains("shell")
    || low.contains("command") || low.contains("terminal")
  {
    return ToolMeta(category: .run, verb: tr("运行"), rawName: rawName)
  }
  if kind == "read" || low.contains("read_file") || low.contains("view_file") || low == "read" {
    return ToolMeta(category: .read, verb: tr("读取"), rawName: rawName)
  }
  if kind == "edit" || kind == "move" || low.contains("edit") || low.contains("write")
    || low.contains("patch") || low.contains("replace")
  {
    return ToolMeta(category: .edit, verb: tr("修改"), rawName: rawName)
  }
  if kind == "delete" || low.contains("delete") || low.contains("remove") {
    return ToolMeta(category: .delete, verb: tr("删除"), rawName: rawName)
  }
  if kind == "search" || low.contains("search") || low.contains("grep") || low.contains("glob")
    || low.contains("find")
  {
    return ToolMeta(category: .search, verb: tr("搜索"), rawName: rawName)
  }
  if kind == "fetch" || low.contains("fetch") || low.contains("http") || low.contains("url") {
    return ToolMeta(category: .fetch, verb: tr("获取"), rawName: rawName)
  }
  let fallback: String
  if !step.title.isEmpty && step.name.isEmpty && step.title.count <= 12 {
    fallback = step.title
  } else if !rawName.isEmpty {
    let tail = rawName.split(separator: "/").last.map(String.init) ?? rawName
    let clean = tail.replacingOccurrences(of: "_", with: " ").replacingOccurrences(
      of: "-", with: " "
    ).trimmingCharacters(in: .whitespaces)
    fallback =
      clean.count > 16 ? String(clean.prefix(15)) + "…" : (clean.isEmpty ? tr("调用") : clean)
  } else {
    fallback = tr("调用")
  }
  return ToolMeta(category: .other, verb: fallback, rawName: rawName)
}

private func groupSteps(_ steps: [TraceStep], onlyFailed: Bool) -> [ProcessBlock] {
  var blocks: [ProcessBlock] = []
  var pendingTools: [TraceStep] = []
  func flushTools() {
    guard !pendingTools.isEmpty else { return }
    let filtered = onlyFailed ? pendingTools.filter { $0.status == "failed" } : pendingTools
    if let first = filtered.first {
      blocks.append(.tools(id: "tools-\(first.id)", steps: filtered))
    }
    pendingTools.removeAll()
  }
  for step in steps {
    if step.kind == "tool" {
      pendingTools.append(step)
      continue
    }
    flushTools()
    if onlyFailed { continue }
    if step.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !step.isLive {
      continue
    }
    if step.kind == "thought" {
      blocks.append(.thought(step))
    } else if step.kind == "message" {
      blocks.append(.message(step))
    }
  }
  flushTools()
  return blocks
}

@MainActor private func summarizeToolGroup(_ steps: [TraceStep]) -> String {
  var run = 0
  var read = 0
  var edit = 0
  var search = 0
  var fetch = 0
  var memory = 0
  var record = 0
  var other = 0
  for s in steps {
    switch classifyTool(s).category {
    case .run: run += 1
    case .read: read += 1
    case .edit, .delete: edit += 1
    case .search: search += 1
    case .fetch: fetch += 1
    case .memory: memory += 1
    case .record: record += 1
    case .other: other += 1
    }
  }
  var parts: [String] = []
  if run > 0 { parts.append(tr("已运行 %@ 个命令", run)) }
  if read > 0 { parts.append(tr("已读取 %@ 个文件", read)) }
  if edit > 0 { parts.append(tr("已修改 %@ 个文件", edit)) }
  if search > 0 { parts.append(tr("已搜索 %@ 次", search)) }
  if fetch > 0 { parts.append(tr("已获取 %@ 个网页", fetch)) }
  if memory > 0 { parts.append(tr("已访问记忆 %@ 次", memory)) }
  if record > 0 { parts.append(tr("已记录 %@ 条进展", record)) }
  if other > 0 { parts.append(tr("已调用 %@ 个工具", other)) }
  let sep = Preferences.shared.language == .english ? ", " : "，"
  if parts.isEmpty { return tr("已调用 %@ 个工具", steps.count) }
  if parts.count <= 2 { return parts.joined(separator: sep) }
  return parts.prefix(2).joined(separator: sep) + sep + tr("共 %@ 次调用", steps.count)
}

// MARK: - JSON & MCP Payload Unwrapping

private func parseJSON(_ raw: String) -> Any? {
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard let first = trimmed.first, first == "{" || first == "[" || first == "\"",
    let data = trimmed.data(using: .utf8)
  else { return nil }
  return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
}

private func unwrapNested(_ value: Any, depth: Int = 0) -> Any {
  guard depth < 4 else { return value }
  if let s = value as? String {
    if let inner = parseJSON(s), inner is [String: Any] || inner is [Any] {
      return unwrapNested(inner, depth: depth + 1)
    }
    return s
  }
  if let arr = value as? [Any] {
    return arr.map { unwrapNested($0, depth: depth + 1) }
  }
  if let dict = value as? [String: Any] {
    if let content = dict["content"] as? [[String: Any]], !content.isEmpty {
      let texts = content.compactMap { item -> String? in
        guard (item["type"] as? String) == "text", let text = item["text"] as? String else {
          return nil
        }
        return text
      }
      if texts.count == content.count {
        let joined = texts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let unwrapped: Any =
          parseJSON(joined).map { unwrapNested($0, depth: depth + 1) } ?? joined
        if (dict["isError"] as? Bool) == true {
          if var obj = unwrapped as? [String: Any] {
            obj["isError"] = true
            return obj
          }
          return ["error": unwrapped]
        }
        return unwrapped
      }
    }
    var out: [String: Any] = [:]
    for (k, v) in dict {
      out[k] = unwrapNested(v, depth: depth + 1)
    }
    return out
  }
  return value
}

private func parsePayload(_ raw: String) -> Any? {
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return nil }
  if let parsed = parseJSON(trimmed) {
    return unwrapNested(parsed)
  }
  return trimmed
}

private func firstSentence(_ text: String) -> String {
  for raw in text.split(whereSeparator: \.isNewline) {
    let line = raw.trimmingCharacters(in: .whitespaces)
    if !line.isEmpty {
      return line.count > 140 ? String(line.prefix(139)) + "…" : line
    }
  }
  return ""
}

@MainActor private func extractErrorReason(_ step: TraceStep) -> String? {
  guard step.status == "failed" else { return nil }
  guard let out = parsePayload(step.output) else { return nil }
  if let s = out as? String {
    let line = firstSentence(s)
    return line.isEmpty ? nil : line
  }
  if let dict = out as? [String: Any] {
    for key in ["error", "err", "message", "stderr", "output", "formatted_output", "text"] {
      if let s = dict[key] as? String {
        let line = firstSentence(s)
        if !line.isEmpty { return line }
      }
    }
    if let code = (dict["exit_code"] ?? dict["exitCode"] ?? dict["code"]) as? Int, code != 0 {
      return tr("退出码 %@", code)
    }
  }
  return nil
}

private func unwrapCommand(_ value: Any) -> String? {
  if let s = value as? String {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
  }
  if let arr = value as? [String], !arr.isEmpty {
    if arr.count >= 3,
      ["bash", "/bin/bash", "sh", "/bin/sh", "zsh", "/bin/zsh"].contains(arr[0]),
      arr[1] == "-lc" || arr[1] == "-c"
    {
      return arr[2].trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return arr.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
  }
  return nil
}

private func shortId(_ value: String) -> String {
  guard value.count > 16 else { return value }
  return "\(value.prefix(8))…\(value.suffix(4))"
}

private func isIdentifierString(key: String, value: String) -> Bool {
  if UUID(uuidString: value) != nil { return true }
  let lk = key.lowercased()
  if (lk == "id" || lk.hasSuffix("id") || lk.hasSuffix("_id")) && value.count >= 24
    && value.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") })
  {
    return true
  }
  return false
}

@MainActor private func fieldLabel(_ key: String, isOutput: Bool) -> String {
  switch key.lowercased() {
  case "cmd", "command", "commandline", "script": tr("命令")
  case "path", "file_path", "filepath", "targetfile", "absolutepath", "filename", "file": tr("路径")
  case "workdir", "cwd", "directorypath", "searchpath": tr("目录")
  case "query": tr("查询")
  case "pattern", "regex", "glob": tr("匹配")
  case "url", "uri": tr("地址")
  case "text": isOutput ? tr("结果") : tr("内容")
  case "body", "content": tr("内容")
  case "kind": tr("类型")
  case "key": tr("键")
  case "project": tr("项目")
  case "prompt": tr("提示词")
  case "task": tr("任务")
  case "error", "err": tr("错误")
  case "stderr": tr("错误输出")
  case "stdout", "output", "aggregated_output", "formatted_output": tr("输出")
  case "result", "results": tr("结果")
  case "reply": tr("回复")
  case "message": tr("消息")
  case "status": tr("状态")
  case "exit_code", "exitcode", "code": tr("退出码")
  case "count": tr("数量")
  case "items": tr("条目")
  case "matches": tr("匹配")
  default: key
  }
}

private let skipInputKeys: Set<String> = [
  "yield_time_ms", "max_output_tokens", "tty", "login", "waitmsbeforeasync",
  "justification", "sandbox_permissions",
]

private func isCodeKey(_ key: String) -> Bool {
  let lk = key.lowercased()
  return [
    "cmd", "command", "commandline", "script", "path", "file_path", "filepath",
    "targetfile", "absolutepath", "filename", "workdir", "cwd", "url", "uri",
    "key", "pattern", "regex", "glob", "stdout", "stderr", "output",
    "aggregated_output", "formatted_output",
  ].contains(lk) || lk.hasSuffix("id") || lk.hasSuffix("_id")
}

@MainActor private func formatField(
  key: String, value: Any, category: ActionCategory, isOutput: Bool
) -> PreviewField? {
  if value is NSNull { return nil }
  let lk = key.lowercased()
  if ["cmd", "command", "commandline"].contains(lk), let cmd = unwrapCommand(value) {
    return PreviewField(
      id: key, label: fieldLabel(key, isOutput: isOutput), value: cmd, kind: .code,
      tailLines: nil, headLines: nil)
  }
  if let num = value as? NSNumber {
    if CFGetTypeID(num) == CFBooleanGetTypeID() {
      return PreviewField(
        id: key, label: fieldLabel(key, isOutput: isOutput),
        value: num.boolValue ? tr("是") : tr("否"), kind: .muted, tailLines: nil, headLines: nil)
    }
    return PreviewField(
      id: key, label: fieldLabel(key, isOutput: isOutput), value: num.stringValue, kind: .muted,
      tailLines: nil, headLines: nil)
  }
  if let s = value as? String {
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if isIdentifierString(key: key, value: trimmed) {
      return PreviewField(
        id: key, label: fieldLabel(key, isOutput: isOutput), value: shortId(trimmed), kind: .code,
        tailLines: nil, headLines: nil)
    }
    let tail =
      isOutput
        && (category == .run
          || ["stdout", "stderr", "output", "aggregated_output", "formatted_output"].contains(lk))
      ? 20 : nil
    let head = isOutput && category == .read && tail == nil ? 8 : nil
    let kind: PreviewField.Kind = (isCodeKey(key) || tail != nil || head != nil) ? .code : .text
    return PreviewField(
      id: key, label: fieldLabel(key, isOutput: isOutput), value: trimmed, kind: kind,
      tailLines: tail, headLines: head)
  }
  if let arr = value as? [Any] {
    guard !arr.isEmpty else { return nil }
    if let strings = arr as? [String], strings.count <= 5 {
      return PreviewField(
        id: key, label: fieldLabel(key, isOutput: isOutput), value: strings.joined(separator: "\n"),
        kind: isCodeKey(key) ? .code : .text, tailLines: nil, headLines: nil)
    }
    return PreviewField(
      id: key, label: fieldLabel(key, isOutput: isOutput), value: tr("%@ 项", arr.count),
      kind: .muted, tailLines: nil, headLines: nil)
  }
  if let dict = value as? [String: Any] {
    guard !dict.isEmpty else { return nil }
    return PreviewField(
      id: key, label: fieldLabel(key, isOutput: isOutput), value: tr("%@ 项", dict.count),
      kind: .muted, tailLines: nil, headLines: nil)
  }
  return nil
}

private func computeDiffLines(oldText: String?, newText: String) -> [DiffLine] {
  let after = newText.components(separatedBy: .newlines)
  guard let oldText, !oldText.isEmpty else {
    return after.enumerated().map { DiffLine(id: $0.offset, kind: .add, text: $0.element) }
  }
  let before = oldText.components(separatedBy: .newlines)
  var prefix = 0
  while prefix < before.count && prefix < after.count && before[prefix] == after[prefix] {
    prefix += 1
  }
  var suffix = 0
  while suffix < before.count - prefix && suffix < after.count - prefix
    && before[before.count - 1 - suffix] == after[after.count - 1 - suffix]
  {
    suffix += 1
  }
  var rows: [DiffLine] = []
  var idx = 0
  for i in max(0, prefix - 2)..<prefix {
    rows.append(DiffLine(id: idx, kind: .ctx, text: before[i]))
    idx += 1
  }
  for i in prefix..<(before.count - suffix) {
    rows.append(DiffLine(id: idx, kind: .del, text: before[i]))
    idx += 1
  }
  for i in prefix..<(after.count - suffix) {
    rows.append(DiffLine(id: idx, kind: .add, text: after[i]))
    idx += 1
  }
  for i in (after.count - suffix)..<min(after.count, after.count - suffix + 2) {
    rows.append(DiffLine(id: idx, kind: .ctx, text: after[i]))
    idx += 1
  }
  return rows
}

private func prettyJSONString(_ value: Any, truncateLongStrings: Bool) -> String {
  func sanitize(_ v: Any) -> Any {
    if let s = v as? String {
      if truncateLongStrings && s.count > 200 {
        return String(s.prefix(200)) + "…"
      }
      return s
    }
    if let arr = v as? [Any] { return arr.map(sanitize) }
    if let dict = v as? [String: Any] {
      return dict.mapValues(sanitize)
    }
    return v
  }
  let target = truncateLongStrings ? sanitize(value) : value
  if JSONSerialization.isValidJSONObject(target),
    let data = try? JSONSerialization.data(
      withJSONObject: target, options: [.prettyPrinted, .sortedKeys]),
    let text = String(data: data, encoding: .utf8)
  {
    return text
  }
  return String(describing: target)
}

private func grayscaleJSONAttributed(_ jsonText: String) -> AttributedString {
  var result = AttributedString()
  for (idx, line) in jsonText.components(separatedBy: "\n").enumerated() {
    if idx > 0 { result.append(AttributedString("\n")) }
    if let colon = line.range(of: " : ") ?? line.range(of: ": ") {
      let keyPart = String(line[..<colon.lowerBound])
      let valPart = String(line[colon.upperBound...])
      var kAttr = AttributedString(keyPart)
      kAttr.foregroundColor = .inkSecondary
      var sepAttr = AttributedString(": ")
      sepAttr.foregroundColor = .inkTertiary
      var vAttr = AttributedString(valPart)
      vAttr.foregroundColor =
        ["{", "}", "[", "]", "{},", "[],"].contains(valPart.trimmingCharacters(in: .whitespaces))
        ? .inkTertiary : .ink
      result.append(kAttr)
      result.append(sepAttr)
      result.append(vAttr)
    } else {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      var attr = AttributedString(line)
      attr.foregroundColor =
        ["{", "}", "[", "]", "},", "],"].contains(trimmed) ? .inkTertiary : .ink
      result.append(attr)
    }
  }
  return result
}

// MARK: - Main Execution Process View

struct ToolTimeline: View {
  let board: Board
  let entry: ExecutionTurn
  @Environment(\.scenePhase) private var phase
  @AppStorage("toolDetailView") private var detailView = "preview"
  @State private var trace: TraceResponse?
  @State private var issue: String?
  @State private var retry = 0
  @State private var onlyFailed = false
  @State private var expandAll: Bool? = nil

  private var pollTaskID: String {
    "\(phase == .active)|\(entry.id)|\(entry.status)|\(entry.callCount)|\(retry)"
  }

  private var turn: TraceTurn? { trace?.turns.first }
  private var steps: [TraceStep] { turn?.steps ?? [] }
  private var isLive: Bool {
    entry.status == "in_progress" || turn?.status == "in_progress"
      || steps.contains(where: \.isLive)
  }
  private var toolSteps: [TraceStep] { steps.filter { $0.kind == "tool" } }
  private var failedCount: Int { toolSteps.filter { $0.status == "failed" }.count }
  private var hasExpandable: Bool { steps.contains { $0.kind == "thought" || $0.kind == "tool" } }

  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space4) {
      if let issue { RetryRow(message: issue) { retry += 1 } }
      if let trace {
        let now = trace.now
        if steps.isEmpty && !isLive {
          if !entry.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            ReportText(bodyText: entry.body).font(.deernovaBody).foregroundStyle(.ink)
              .textSelection(.enabled)
          } else {
            Text(tr("尚无执行过程")).font(.subheadline).foregroundStyle(.inkTertiary)
          }
        } else {
          if !toolSteps.isEmpty || hasExpandable {
            HStack(spacing: Deernova.space3) {
              if !toolSteps.isEmpty {
                Text(tr("%@ 次调用", toolSteps.count))
                  .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
              }
              if failedCount > 0 {
                Text(tr("%@ 次失败", failedCount))
                  .font(.caption).monospacedDigit().foregroundStyle(.danger)
              }
              Spacer(minLength: 0)
              if failedCount > 0 {
                Button {
                  onlyFailed.toggle()
                } label: {
                  Text(tr("只看失败 (%@)", failedCount))
                    .font(.caption.weight(onlyFailed ? .medium : .regular))
                    .foregroundStyle(onlyFailed ? .danger : .inkSecondary)
                    .padding(.horizontal, Deernova.space2)
                    .padding(.vertical, 4)
                    .background(
                      onlyFailed ? Color.dangerSoft : Color.clear,
                      in: RoundedRectangle(cornerRadius: Deernova.radiusXs))
                }
                .buttonStyle(.plain)
              }
              if hasExpandable && !onlyFailed {
                Button {
                  expandAll = !(expandAll ?? false)
                } label: {
                  Text(tr((expandAll ?? false) ? "全部收起" : "全部展开"))
                    .font(.caption).foregroundStyle(.inkTertiary)
                }
                .buttonStyle(.plain)
              }
            }
          }

          let blocks = groupSteps(steps, onlyFailed: onlyFailed)
          ForEach(blocks) { block in
            switch block {
            case .thought(let step):
              ThinkingBlockView(step: step, now: now, forcedOpen: expandAll)
            case .tools(_, let group):
              ToolGroupView(
                steps: group, now: now, forcedOpen: expandAll, onlyFailed: onlyFailed,
                detailView: $detailView)
            case .message(let step):
              ReportText(bodyText: step.output)
                .font(.deernovaBody)
                .foregroundStyle(.ink)
                .textSelection(.enabled)
            }
          }

          if isLive {
            RunningFooterView(steps: steps, turnStarted: turn?.started ?? entry.started)
          }
        }
      } else if issue == nil {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
    .onChange(of: failedCount) { _, newValue in
      if newValue == 0 && onlyFailed { onlyFailed = false }
    }
    .task(id: pollTaskID) {
      guard phase == .active else { return }
      await reload()
    }
  }

  private func reload() async {
    do {
      while !Task.isCancelled {
        let result: TraceResponse = try await board.api.get(
          "/turns/trace", query: ["turn": entry.id])
        guard !Task.isCancelled else { return }
        trace = result
        issue = nil
        let live =
          entry.status == "in_progress"
          || result.turns.contains {
            $0.status == "in_progress" || $0.steps.contains(where: \.isLive)
          }
        if !live { return }
        try await Task.sleep(for: .seconds(1))
      }
    } catch {
      if !Task.isCancelled { issue = error.localizedDescription }
    }
  }
}

private struct ThinkingBlockView: View {
  let step: TraceStep
  let now: Int
  let forcedOpen: Bool?
  @State private var open = false

  private var label: String {
    if step.isLive { return tr("正在思考") }
    if let ms = step.durationMs(now: now), ms >= 1000 {
      return tr("已思考 %@", formatElapsed(ms, compact: true))
    }
    return tr("思考过程")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      Button {
        open.toggle()
      } label: {
        HStack(spacing: Deernova.space2) {
          ThinkingIcon(size: Deernova.iconSizeMd).foregroundStyle(.inkTertiary)
          Text(label).font(.deernovaBody).foregroundStyle(.inkSecondary)
          Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.inkTertiary)
            .rotationEffect(.degrees(open ? 90 : 0))
          Spacer(minLength: 0)
        }
        .frame(minHeight: Deernova.hitMin)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)

      if open {
        let content = step.output.trimmingCharacters(in: .whitespacesAndNewlines)
        Group {
          if content.isEmpty {
            Text(tr("正在思考")).foregroundStyle(.inkTertiary)
          } else {
            ReportText(bodyText: content).textSelection(.enabled)
          }
        }
        .font(.deernovaCallout)
        .foregroundStyle(.inkSecondary)
        .padding(.leading, Deernova.space3)
        .overlay(alignment: .leading) {
          Rectangle().fill(.line).frame(width: Deernova.strokeLine)
        }
        .padding(.leading, 7)
      }
    }
    .onChange(of: forcedOpen) { _, next in
      if let next { open = next }
    }
  }
}

private struct ToolGroupView: View {
  let steps: [TraceStep]
  let now: Int
  let forcedOpen: Bool?
  let onlyFailed: Bool
  @Binding var detailView: String
  @State private var open = false
  @State private var visibleCount = 40

  private var failedCount: Int { steps.filter { $0.status == "failed" }.count }

  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      Button {
        open.toggle()
      } label: {
        HStack(spacing: Deernova.space2) {
          Image(systemName: "wrench.adjustable")
            .font(.footnote)
            .foregroundStyle(.inkTertiary)
          Text(summarizeToolGroup(steps))
            .font(.deernovaBody)
            .foregroundStyle(.inkSecondary)
            .multilineTextAlignment(.leading)
          if failedCount > 0 && !onlyFailed {
            Text(tr("%@ 次失败", failedCount))
              .font(.caption).monospacedDigit().foregroundStyle(.danger)
              .fixedSize()
          }
          Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.inkTertiary)
            .rotationEffect(.degrees(open ? 90 : 0))
          Spacer(minLength: 0)
        }
        .frame(minHeight: Deernova.hitMin)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)

      if open {
        let shown = onlyFailed ? steps : Array(steps.prefix(visibleCount))
        let remaining = steps.count - shown.count
        VStack(alignment: .leading, spacing: 2) {
          ForEach(shown) { step in
            StepRowView(step: step, now: now, detailView: $detailView)
          }
          if remaining > 0 {
            Button {
              visibleCount += 40
            } label: {
              Text(tr("显示其余 %@ 步", remaining))
                .font(.caption).foregroundStyle(.inkSecondary)
                .padding(.vertical, 6).padding(.horizontal, 6)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.leading, Deernova.space3)
        .overlay(alignment: .leading) {
          Rectangle().fill(.line).frame(width: Deernova.strokeLine)
        }
        .padding(.leading, 7)
      }
    }
    .onAppear {
      if onlyFailed { open = true }
    }
    .onChange(of: onlyFailed) { _, flag in
      if flag { open = true }
    }
    .onChange(of: forcedOpen) { _, next in
      if let next, !onlyFailed { open = next }
    }
  }
}

private struct StepRowView: View {
  let step: TraceStep
  let now: Int
  @Binding var detailView: String
  @State private var expanded = false

  private var meta: ToolMeta { classifyTool(step) }
  private var summaryLine: String {
    let base =
      !step.summary.isEmpty
      ? step.summary : (step.title != step.name ? step.title : "")
    if step.status == "failed", let err = extractErrorReason(step) {
      if base.isEmpty { return err }
      if base.contains(err) { return base }
      return "\(base)：\(err)"
    }
    return base
  }
  private var durationText: String {
    if step.status == "interrupted" && step.ended == nil { return tr("已中断") }
    guard let ms = step.durationMs(now: now), ms > 0 || step.ended == nil else { return "" }
    return formatElapsed(ms)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button {
        if step.hasDetail { expanded.toggle() }
      } label: {
        HStack(spacing: Deernova.space2) {
          statusGlyph
          Text(meta.verb)
            .font(.deernovaCallout.weight(.semibold))
            .foregroundStyle(step.status == "interrupted" ? .inkTertiary : .ink)
            .fixedSize()
          if !summaryLine.isEmpty {
            Text(summaryLine)
              .font(.caption.monospaced())
              .foregroundStyle(step.status == "failed" ? .danger : .inkSecondary)
              .lineLimit(1)
          }
          Spacer(minLength: 0)
          if !durationText.isEmpty {
            Text(durationText)
              .font(.caption).monospacedDigit()
              .foregroundStyle(.inkTertiary)
              .fixedSize()
          }
        }
        .padding(.horizontal, 6)
        .frame(minHeight: Deernova.buttonHeightMd)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .disabled(!step.hasDetail)

      if expanded && step.hasDetail {
        ToolDetailView(step: step, meta: meta, detailView: $detailView)
          .padding(.leading, 26)
          .padding(.bottom, 4)
      }
    }
  }

  @ViewBuilder private var statusGlyph: some View {
    if step.isLive {
      ProgressView().controlSize(.mini).tint(.ink)
        .frame(width: 16, height: 16)
    } else if step.status == "completed" {
      Image(systemName: "checkmark.circle.fill")
        .font(.footnote).foregroundStyle(.success)
        .frame(width: 16, height: 16)
    } else if step.status == "failed" {
      Image(systemName: "xmark.circle.fill")
        .font(.footnote).foregroundStyle(.danger)
        .frame(width: 16, height: 16)
    } else {
      Image(systemName: "nosign")
        .font(.footnote).foregroundStyle(.inkTertiary)
        .frame(width: 16, height: 16)
    }
  }
}

private struct ToolDetailView: View {
  let step: TraceStep
  let meta: ToolMeta
  @Binding var detailView: String
  @State private var copied = false
  @State private var showFullJSON = false

  private var parsedInput: Any? { parsePayload(step.input) }
  private var parsedOutput: Any? { parsePayload(step.output) }

  private var inputFields: [PreviewField] {
    guard let input = parsedInput else { return [] }
    if let dict = input as? [String: Any] {
      return dict.keys.sorted().compactMap { key in
        guard !skipInputKeys.contains(key.lowercased()), let val = dict[key] else { return nil }
        return formatField(key: key, value: val, category: meta.category, isOutput: false)
      }
    }
    if let field = formatField(
      key: "input", value: input, category: meta.category, isOutput: false)
    {
      return [
        PreviewField(
          id: "input", label: tr("输入"), value: field.value, kind: field.kind,
          tailLines: field.tailLines, headLines: field.headLines)
      ]
    }
    return []
  }

  private var parsedOutputs: (fields: [PreviewField], diffs: [DiffEntry]) {
    guard let output = parsedOutput else { return ([], []) }
    var fields: [PreviewField] = []
    var diffs: [DiffEntry] = []
    if let dict = output as? [String: Any] {
      if let rawDiffs = dict["_diffs"] as? [[String: Any]] {
        for (i, d) in rawDiffs.enumerated() {
          if let newText = d["newText"] as? String {
            diffs.append(
              DiffEntry(
                id: i, path: (d["path"] as? String) ?? "",
                oldText: d["oldText"] as? String, newText: newText))
          }
        }
      }
      let exitCode = (dict["exit_code"] ?? dict["exitCode"]) as? Int
      var errorAdded = false
      if step.status == "failed" || (dict["isError"] as? Bool) == true
        || (exitCode != nil && exitCode != 0)
      {
        let msg =
          (dict["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
          ?? (dict["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
          ?? (dict["stderr"] as? String).map(firstSentence)
          ?? (exitCode.map { $0 != 0 ? tr("退出码 %@", $0) : "" })
          ?? ""
        if !msg.isEmpty {
          let finalMsg: String
          if let exitCode, exitCode != 0, !msg.contains("\(exitCode)") {
            finalMsg = "\(msg)（\(tr("退出码 %@", exitCode))）"
          } else {
            finalMsg = msg
          }
          fields.append(
            PreviewField(
              id: "_error", label: tr("错误"), value: finalMsg, kind: .error,
              tailLines: nil, headLines: nil))
          errorAdded = true
        }
      }
      for key in dict.keys.sorted() {
        let lk = key.lowercased()
        if lk == "_diffs" || lk == "iserror" || lk == "_truncated" { continue }
        if lk == "exit_code" || lk == "exitcode", (dict[key] as? Int) == 0 { continue }
        if errorAdded && lk == "error" { continue }
        if let val = dict[key],
          let f = formatField(key: key, value: val, category: meta.category, isOutput: true)
        {
          fields.append(f)
        }
      }
    } else if let str = output as? String {
      let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        if step.status == "failed" {
          fields.append(
            PreviewField(
              id: "_error", label: tr("错误"), value: firstSentence(trimmed), kind: .error,
              tailLines: nil, headLines: nil))
          if trimmed.contains("\n") {
            fields.append(
              PreviewField(
                id: "output", label: tr("输出"), value: trimmed, kind: .code,
                tailLines: 20, headLines: nil))
          }
        } else {
          fields.append(
            PreviewField(
              id: "output", label: tr("输出"), value: trimmed,
              kind: (meta.category == .run || meta.category == .read) ? .code : .text,
              tailLines: meta.category == .run ? 20 : nil,
              headLines: meta.category == .read ? 8 : nil))
        }
      }
    } else if let f = formatField(
      key: "output", value: output, category: meta.category, isOutput: true)
    {
      fields.append(
        PreviewField(
          id: "output", label: tr("输出"), value: f.value, kind: f.kind,
          tailLines: f.tailLines, headLines: f.headLines))
    }
    return (fields, diffs)
  }

  private var rawCopyPayload: String {
    var bundle: [String: Any] = ["tool": meta.rawName, "status": step.status]
    if let parsedInput { bundle["input"] = parsedInput }
    if let parsedOutput { bundle["output"] = parsedOutput }
    return prettyJSONString(bundle, truncateLongStrings: false)
  }

  var body: some View {
    let out = parsedOutputs
    VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(meta.rawName.isEmpty ? tr("工具") : meta.rawName)
          .font(.caption.monospaced())
          .foregroundStyle(.inkTertiary)
          .lineLimit(1)
        Spacer(minLength: 0)
        Picker(tr("显示方式"), selection: $detailView) {
          Text(tr("预览")).tag("preview")
          Text("JSON").tag("json")
        }
        .pickerStyle(.segmented)
        .controlSize(.mini)
        .frame(width: 112)
        Button {
          UIPasteboard.general.string = rawCopyPayload
          copied = true
          Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1500))
            copied = false
          }
        } label: {
          Image(systemName: copied ? "checkmark" : "doc.on.doc")
            .font(.caption)
            .foregroundStyle(copied ? .success : .inkTertiary)
            .frame(width: 28, height: 28)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? tr("已复制") : tr("复制原始数据"))
      }

      ScrollView {
        VStack(alignment: .leading, spacing: Deernova.space2) {
          if detailView == "json" {
            if let parsedInput {
              Text(tr("输入")).font(.caption).foregroundStyle(.inkTertiary)
              jsonBlock(parsedInput)
            }
            if let parsedOutput {
              Text(tr("输出")).font(.caption).foregroundStyle(.inkTertiary)
              jsonBlock(parsedOutput)
            }
          } else {
            if !inputFields.isEmpty {
              fieldGrid(inputFields)
            }
            if !inputFields.isEmpty && (!out.fields.isEmpty || !out.diffs.isEmpty) {
              Divider()
            }
            if !out.fields.isEmpty {
              fieldGrid(out.fields)
            }
            ForEach(out.diffs) { diff in
              DiffBlockView(diff: diff)
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .frame(maxHeight: Deernova.toolDetailMaxHeight)
    }
    .padding(.horizontal, Deernova.space3)
    .padding(.vertical, Deernova.space2)
    .background(.surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.radiusSm))
  }

  private func fieldGrid(_ fields: [PreviewField]) -> some View {
    Grid(alignment: .topLeading, horizontalSpacing: Deernova.space2, verticalSpacing: 6) {
      ForEach(fields) { field in
        GridRow {
          Text(field.label)
            .font(.caption)
            .foregroundStyle(field.kind == .error ? .danger : .inkTertiary)
            .lineLimit(1)
            .frame(width: Deernova.toolKeyWidth, alignment: .leading)
          ExpandableFieldView(field: field)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    }
  }

  @ViewBuilder private func jsonBlock(_ value: Any) -> some View {
    let full = prettyJSONString(value, truncateLongStrings: false)
    let compact = prettyJSONString(value, truncateLongStrings: true)
    let shown = showFullJSON ? full : compact
    VStack(alignment: .leading, spacing: 4) {
      Text(grayscaleJSONAttributed(shown))
        .font(.caption.monospaced())
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
      if full.count != compact.count {
        Button(showFullJSON ? tr("收起") : tr("展开全部（%@ 字）", full.count)) {
          showFullJSON.toggle()
        }
        .font(.caption).foregroundStyle(.inkSecondary)
        .buttonStyle(.plain)
      }
    }
  }
}

private struct ExpandableFieldView: View {
  let field: PreviewField
  @State private var expanded = false

  var body: some View {
    if field.kind == .error {
      Text(field.value).font(.deernovaCallout).foregroundStyle(.ink).textSelection(.enabled)
    } else if field.kind == .muted {
      Text(field.value).font(.deernovaCallout).foregroundStyle(.inkSecondary)
    } else if field.tailLines != nil || field.headLines != nil {
      let lines = field.value.components(separatedBy: .newlines)
      let limit = field.tailLines ?? field.headLines ?? 20
      let overflow = lines.count > limit
      let shown: String = {
        guard !expanded && overflow else { return field.value }
        return field.tailLines != nil
          ? lines.suffix(limit).joined(separator: "\n")
          : lines.prefix(limit).joined(separator: "\n")
      }()
      VStack(alignment: .leading, spacing: 4) {
        Text(shown)
          .font(.caption.monospaced())
          .foregroundStyle(.inkSecondary)
          .textSelection(.enabled)
        if overflow {
          Button(expanded ? tr("收起") : tr("展开全部（%@ 行）", lines.count)) {
            expanded.toggle()
          }
          .font(.caption).foregroundStyle(.inkSecondary)
          .buttonStyle(.plain)
        }
      }
    } else {
      let isLong =
        field.value.count > 120 || field.value.components(separatedBy: .newlines).count > 2
      VStack(alignment: .leading, spacing: 4) {
        Text(field.value)
          .font(field.kind == .code ? .caption.monospaced() : .deernovaCallout)
          .foregroundStyle(field.kind == .code ? .inkSecondary : .ink)
          .lineLimit(expanded ? nil : 2)
          .textSelection(.enabled)
        if isLong {
          Button(expanded ? tr("收起") : tr("展开全部（%@ 字）", field.value.count)) {
            expanded.toggle()
          }
          .font(.caption).foregroundStyle(.inkSecondary)
          .buttonStyle(.plain)
        }
      }
    }
  }
}

private struct DiffBlockView: View {
  let diff: DiffEntry
  @State private var expanded = false

  var body: some View {
    let rows = computeDiffLines(oldText: diff.oldText, newText: diff.newText)
    let overflow = rows.count > 20
    let shown = expanded || !overflow ? rows : Array(rows.prefix(20))
    VStack(alignment: .leading, spacing: 4) {
      if !diff.path.isEmpty {
        Text(diff.path).font(.caption.monospaced()).foregroundStyle(.inkSecondary)
      }
      VStack(alignment: .leading, spacing: 0) {
        ForEach(shown) { row in
          HStack(alignment: .top, spacing: 4) {
            Text(row.kind == .add ? "+" : row.kind == .del ? "−" : " ")
              .foregroundStyle(
                row.kind == .add ? .success : row.kind == .del ? .danger : .inkTertiary)
            Text(row.text.isEmpty ? " " : row.text)
              .foregroundStyle(row.kind == .ctx ? .inkSecondary : .ink)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .font(.caption.monospaced())
          .padding(.horizontal, 6).padding(.vertical, 1)
          .background(
            row.kind == .add
              ? Color.successSoft : row.kind == .del ? Color.dangerSoft : Color.clear)
        }
      }
      .clipShape(RoundedRectangle(cornerRadius: Deernova.radiusXs))
      if overflow {
        Button(expanded ? tr("收起") : tr("展开全部（%@ 行）", rows.count)) {
          expanded.toggle()
        }
        .font(.caption).foregroundStyle(.inkSecondary)
        .buttonStyle(.plain)
      }
    }
  }
}

private struct RunningFooterView: View {
  let steps: [TraceStep]
  let turnStarted: Int

  private var activeStep: TraceStep? { steps.last(where: \.isLive) }

  @MainActor private var actionLabel: String {
    guard let step = activeStep else { return tr("正在推进") }
    if step.kind == "thought" { return tr("正在思考") }
    if step.kind == "message" { return tr("正在生成回复") }
    switch classifyTool(step).category {
    case .run: return tr("正在运行命令")
    case .read: return tr("正在读取文件")
    case .edit, .delete: return tr("正在修改文件")
    case .search: return tr("正在搜索")
    case .fetch: return tr("正在获取网页")
    case .memory: return tr("正在查询记忆")
    case .record: return tr("正在记录进展")
    case .other: return tr("正在调用工具")
    }
  }

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { context in
      let base = activeStep?.started ?? turnStarted
      let elapsedMs = max(0, Int(context.date.timeIntervalSince1970 * 1000) - base)
      HStack(spacing: Deernova.space2) {
        if activeStep?.kind == "thought" {
          ThinkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
        } else {
          WorkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
        }
        Text(actionLabel).font(.deernovaBody).foregroundStyle(.inkSecondary)
        if elapsedMs >= 1000 {
          Text(formatElapsed(elapsedMs, compact: true))
            .font(.deernovaBody).monospacedDigit().foregroundStyle(.inkTertiary)
        }
      }
    }
  }
}
