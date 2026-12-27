import SwiftUI

struct EntryTime: View {
  let created: TimeInterval
  var compact = false
  var body: some View {
    let timestamp = Date(timeIntervalSince1970: created)
    let locale = Preferences.shared.locale
    let today = Calendar.current.isDateInToday(timestamp)
    if compact {
      Text(
        today
          ? timestamp.formatted(.dateTime.hour().minute().locale(locale))
          : timestamp.formatted(.dateTime.month().day().hour().minute().locale(locale))
      ).lineLimit(1).monospacedDigit()
    } else {
      Text(
        timestamp.formatted(
          Date.FormatStyle(date: today ? .omitted : .abbreviated, time: .shortened, locale: locale))
      ).monospacedDigit().lineLimit(1)
    }
  }
}

private final class CachedAttributedString {
  let value: AttributedString
  init(_ value: AttributedString) { self.value = value }
}

@MainActor private let reportTextCache: NSCache<NSString, CachedAttributedString> = {
  let cache = NSCache<NSString, CachedAttributedString>()
  cache.countLimit = 256
  return cache
}()

// Keep line breaks in turn replies. Never turn local paths or agent-provided URLs
// into active navigation in the workspace.
struct ReportText: View {
  private let content: AttributedString

  @MainActor init(bodyText: String) {
    let key = bodyText as NSString
    if let cached = reportTextCache.object(forKey: key) {
      content = cached.value
      return
    }
    let source = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
    var fenced = false
    var result = AttributedString()
    for line in source.components(separatedBy: "\n") {
      if line.hasPrefix("```") {
        fenced.toggle()
        continue
      }
      if !result.characters.isEmpty { result.append(AttributedString("\n")) }
      if fenced {
        var code = AttributedString(line)
        code.font = .deernovaCode
        result.append(code)
        continue
      }
      var text = line
      let heading = line.prefix(while: { $0 == "#" }).count
      let title = (1...6).contains(heading) && line.dropFirst(heading).first == " "
      if title { text = String(line.dropFirst(heading + 1)) }
      if text.hasPrefix("- ") || text.hasPrefix("* ") { text = "•  " + text.dropFirst(2) }
      var rich =
        (try? AttributedString(
          markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
        ?? AttributedString(text)
      rich.link = nil
      if title { rich.font = .headline }
      Self.highlightMentions(in: &rich)
      result.append(rich)
    }
    reportTextCache.setObject(CachedAttributedString(result), forKey: key)
    content = result
  }

  private static let mentionRegex = try? NSRegularExpression(
    pattern: #"(?:^|\s)@(?:"([^"\n]+)"|([^\s@]+))"#)

  private static func highlightMentions(in attr: inout AttributedString) {
    guard let regex = mentionRegex else { return }
    let plain = String(attr.characters)
    let nsRange = NSRange(plain.startIndex..<plain.endIndex, in: plain)
    for match in regex.matches(in: plain, range: nsRange) {
      let quotedRange = match.range(at: 1)
      let bareRange = match.range(at: 2)
      let isQuoted = quotedRange.location != NSNotFound
      let targetRange = isQuoted ? quotedRange : bareRange
      guard let swiftPathRange = Range(targetRange, in: plain),
        let fullMatchRange = Range(match.range, in: plain)
      else { continue }
      let path = String(plain[swiftPathRange])
      if !isQuoted && !path.contains("/") && !path.contains(".") { continue }
      guard let atIdx = plain[fullMatchRange].firstIndex(of: "@") else { continue }
      let tokenStringRange = atIdx..<fullMatchRange.upperBound
      guard
        let lower = AttributedString.Index(tokenStringRange.lowerBound, within: attr),
        let upper = AttributedString.Index(tokenStringRange.upperBound, within: attr)
      else { continue }
      attr[lower..<upper].foregroundColor = .link
      attr[lower..<upper].backgroundColor = .linkSoft
    }
  }

  var body: some View {
    Text(content).lineSpacing(Deernova.gapTight / 2)
      .multilineTextAlignment(.leading)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct AuthorMark: View {
  let name: String
  private var isPerson: Bool { name == "我" }
  var body: some View {
    Group {
      if isPerson {
        Image(systemName: "person")
          .font(.caption2.weight(.medium))
          .foregroundStyle(.ink)
          .frame(width: Deernova.iconSizeLg, height: Deernova.iconSizeLg)
          .background(.fillSelected, in: Circle())
      } else {
        Mark(agentLogoName(name), size: 14)
          .foregroundStyle(.inkSecondary)
          .frame(width: Deernova.iconSizeLg, height: Deernova.iconSizeLg)
          .background(.surface, in: RoundedRectangle(cornerRadius: Deernova.radiusXs))
          .overlay {
            RoundedRectangle(cornerRadius: Deernova.radiusXs)
              .strokeBorder(.line, lineWidth: Deernova.strokeLine)
          }
      }
    }
    .accessibilityHidden(true)
  }
}

struct TurnBody: View {
  let item: ExecutionTurn
  var onOpenTools: (() -> Void)? = nil
  var onRetry: (() -> Void)? = nil
  var retrying = false
  private var isCommentTurn: Bool { item.source == "comment" }
  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space4) {
      if !item.prompt.isEmpty {
        VStack(alignment: .leading, spacing: Deernova.space1) {
          HStack(spacing: 6) {
            Text(tr("本轮输入")).font(.caption.weight(.medium)).foregroundStyle(.inkTertiary)
            Text(item.sourceLabel).font(.caption).foregroundStyle(.inkTertiary)
          }
          CollapsibleText(text: item.prompt, lineLimit: 3)
        }
        .padding(.leading, Deernova.space3)
        .overlay(alignment: .leading) {
          Rectangle().fill(.line).frame(width: 2)
        }
      }
      VStack(alignment: .leading, spacing: Deernova.space2) {
        let events = item.events ?? []
        let hasEvents = !events.isEmpty
        Text(hasEvents || !isCommentTurn ? tr("关键记录") : tr("回复"))
          .font(.caption.weight(.medium)).foregroundStyle(.inkTertiary)
        if !item.error.isEmpty {
          HStack(alignment: .top, spacing: Deernova.space2) {
            Text(Preferences.shared.language.diagnostic(item.error))
              .font(.footnote)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let onRetry {
              Button(action: onRetry) {
                Label(tr("重试"), systemImage: "arrow.clockwise")
                  .font(.footnote.weight(.medium))
              }
              .buttonStyle(.plain)
              .disabled(retrying)
            }
          }
          .foregroundStyle(.danger)
          .padding(Deernova.space3)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.dangerSoft, in: RoundedRectangle(cornerRadius: Deernova.radiusMd))
        }
        if hasEvents {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(events) { ev in
              HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
                Text(ev.clockText)
                  .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
                  .frame(width: 40, alignment: .leading)
                Text(ev.kindLabel)
                  .font(.caption.weight(ev.isSummary ? .medium : .regular))
                  .foregroundStyle(ev.isSummary ? .ink : .inkTertiary)
                  .frame(width: 30, alignment: .leading)
                Text(ev.text)
                  .font(.callout.weight(ev.isSummary ? .medium : .regular))
                  .foregroundStyle(.ink)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
              .padding(.vertical, 7)
              if ev.id != events.last?.id { Divider() }
            }
            if item.status == "in_progress" {
              HStack(spacing: Deernova.space2) {
                WorkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
                Text(tr("正在继续推进…")).font(.footnote).foregroundStyle(.brand)
                if let onOpenTools {
                  Button(
                    item.callCount > 0
                      ? tr("查看执行过程 (%@)", item.callCount) : tr("查看执行过程"),
                    action: onOpenTools
                  )
                  .font(.footnote).foregroundStyle(Color.link)
                }
              }
              .padding(.top, Deernova.space2)
            }
            if item.error.isEmpty, let onRetry {
              Button(action: onRetry) {
                Label(tr("重试"), systemImage: "arrow.clockwise")
                  .font(.footnote.weight(.medium)).foregroundStyle(.ink)
                  .padding(.horizontal, Deernova.space3).padding(.vertical, 6)
                  .background(.fillSelected, in: Capsule())
              }
              .buttonStyle(.plain)
              .disabled(retrying)
              .padding(.top, Deernova.space2)
            }
          }
        } else if isCommentTurn {
          if !item.body.isEmpty {
            ReportText(bodyText: item.body).font(.callout).textSelection(.enabled)
          } else if item.error.isEmpty && item.status == "in_progress" {
            HStack(spacing: Deernova.space2) {
              WorkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
              Text(tr("等待回复…")).font(.footnote).foregroundStyle(.brand)
            }
          } else if item.error.isEmpty {
            Text(tr("本轮无文字回复")).font(.footnote).foregroundStyle(.inkTertiary)
          }
        } else if item.status == "in_progress" {
          VStack(alignment: .leading, spacing: Deernova.space2) {
            HStack(spacing: Deernova.space2) {
              WorkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
              Text(tr("正在推进，关键记录将实时同步"))
                .font(.footnote).foregroundStyle(.brand)
            }
            if let onOpenTools {
              Button(
                item.callCount > 0
                  ? tr("查看执行过程 (%@)", item.callCount) : tr("查看执行过程"),
                action: onOpenTools
              )
              .font(.footnote).foregroundStyle(Color.link)
            }
          }
        } else {
          VStack(alignment: .leading, spacing: Deernova.space2) {
            if item.error.isEmpty {
              Text(
                item.status == "interrupted"
                  ? tr("本轮在记录进展前已中断")
                  : item.status == "failed"
                    ? tr("本轮执行失败，暂无关键记录")
                    : tr("本轮暂无关键记录")
              )
              .font(.footnote).foregroundStyle(.inkTertiary)
            }
            if item.error.isEmpty, let onRetry {
              Button(action: onRetry) {
                Label(tr("重试"), systemImage: "arrow.clockwise")
                  .font(.footnote.weight(.medium)).foregroundStyle(.ink)
                  .padding(.horizontal, Deernova.space3).padding(.vertical, 6)
                  .background(.fillSelected, in: Capsule())
              }
              .buttonStyle(.plain)
              .disabled(retrying)
            }
            if let onOpenTools,
              item.callCount > 0
                || !item.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
              Button(
                item.callCount > 0
                  ? tr("查看执行过程 (%@)", item.callCount) : tr("查看执行过程"),
                action: onOpenTools
              )
              .font(.footnote).foregroundStyle(Color.link)
            }
          }
        }
      }
    }
  }
}

struct TurnRow: View {
  let item: ExecutionTurn
  let goal: Goal
  let count: Int
  var body: some View {
    let headline = item.preview
    let snippet = item.snippet
    let waiting = item.status == "in_progress" && goal.approval != nil
    let showState = item.status != "completed"
    let hasMeta =
      showState || item.source == "comment" || item.callCount > 0
      || item.elapsedText != nil || count > 0
    NavigationLink(value: Screen.goal(goal.id, project: goal.project, turnId: item.id)) {
      HStack(alignment: .top, spacing: Deernova.space2) {
        Text("#\(item.turn)")
          .font(.caption.monospaced())
          .foregroundStyle(.inkTertiary)
          .frame(minWidth: 24, alignment: .leading)
          .padding(.top, 2)
        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
            Text(headline)
              .font(.subheadline.weight(.medium))
              .foregroundStyle(.ink)
              .lineLimit(1)
            Spacer(minLength: 0)
            Text(
              Date(timeIntervalSince1970: item.timestamp).formatted(
                .dateTime.hour().minute().locale(Preferences.shared.locale))
            )
            .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary).fixedSize()
            Image(systemName: "chevron.right")
              .font(.caption2.weight(.semibold)).foregroundStyle(.inkTertiary)
          }
          if let snippet {
            Text(snippet.text)
              .font(.footnote)
              .foregroundStyle(snippet.isError ? .danger : .inkSecondary)
              .lineLimit(1)
          }
          if hasMeta {
            HStack(spacing: 8) {
              if showState {
                HStack(spacing: 4) {
                  if item.status == "in_progress" && !waiting {
                    ProgressView().controlSize(.mini).tint(.brand)
                  } else {
                    Circle().fill(waiting ? Color.warning : item.tone).frame(width: 6, height: 6)
                  }
                  Text(waiting ? tr("等待授权") : item.outcome)
                }
                .foregroundStyle(waiting ? Color.warning : item.tone)
                .fontWeight(.medium)
                .fixedSize()
              }
              if item.source == "comment" {
                Image(systemName: "text.bubble").font(.caption2)
                  .accessibilityLabel(tr("评论触发"))
              }
              if item.callCount > 0 {
                Text(tr("%@ 次调用", item.callCount)).lineLimit(1)
              }
              if let elapsed = item.elapsedText {
                Text(elapsed).lineLimit(1)
              }
              if count > 0 {
                HStack(spacing: 3) {
                  Image(systemName: "text.bubble").font(.caption2)
                  Text(count.formatted())
                }
                .fixedSize()
              }
            }
            .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
            .lineLimit(1)
          }
        }
      }
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
  }
}

extension Entry {
  @MainActor var replyHint: String { author == "我" ? tr("补充评论…") : tr("回复…") }
}

struct CommentThread: View {
  let board: Board
  let goal: Goal
  let root: Entry
  let context: String?
  let replies: [Entry]
  let turnsByComment: [String: ExecutionTurn]
  let reply: () -> Void
  private var closed: Bool { root.resolved == 1 }
  private func change(_ action: String, _ item: Entry) {
    board.action("/comments/" + action, ["id": goal.id, "comment": item.id])
  }
  private var attachedRuns: [String: ExecutionTurn] {
    let messages = [root] + replies
    var result: [String: ExecutionTurn] = [:]
    for i in messages.indices {
      let msg = messages[i]
      guard let triggered = turnsByComment[msg.id] else { continue }
      let next = i + 1 < messages.count ? messages[i + 1] : nil
      let hostId: String
      if let next, next.author != "我", next.created >= triggered.timestamp - 2 {
        hostId = next.id
      } else {
        hostId = msg.id
      }
      result[hostId] = triggered
    }
    return result
  }
  var body: some View {
    let messages = [root] + replies
    let runs = attachedRuns
    VStack(alignment: .leading, spacing: Deernova.space2) {
      if let quote = root.quote ?? context {
        Text(quote).font(.footnote).foregroundStyle(.inkSecondary).lineLimit(2)
          .padding(.leading, Deernova.space2).overlay(alignment: .leading) {
            Rectangle().fill(.lineControl).frame(width: 2)
          }
      }
      VStack(alignment: .leading, spacing: 0) {
        ForEach(Array(messages.enumerated()), id: \.element.id) { index, item in
          let hasNext = index < messages.count - 1
          HStack(alignment: .top, spacing: 8) {
            AuthorMark(name: item.author)
              .padding(.top, 1)
            VStack(alignment: .leading, spacing: 4) {
              HStack(spacing: 6) {
                Text(agentDisplayName(item.author))
                  .font(.footnote.weight(.medium)).foregroundStyle(.ink)
                EntryTime(created: item.created).font(.caption).foregroundStyle(.inkTertiary)
                Spacer(minLength: 0)
                if item.id == root.id && !goal.isArchived {
                  Button {
                    change(closed ? "reopen" : "resolve", root)
                  } label: {
                    Image(systemName: closed ? "arrow.uturn.backward" : "checkmark")
                      .font(.caption.weight(.medium))
                      .foregroundStyle(.inkTertiary)
                      .frame(width: 32, height: 22)
                      .contentShape(.rect)
                  }
                  .accessibilityLabel(closed ? tr("重新打开讨论") : tr("解决讨论"))
                  .disabled(board.working)
                }
              }
              .frame(minHeight: 22)
              if !item.body.isEmpty {
                CollapsibleContent(lineLimit: 5) {
                  ReportText(bodyText: item.body).font(.callout).textSelection(.enabled)
                }
              }
              if let attachments = item.attachments, !attachments.isEmpty {
                SavedAttachmentStrip(api: board.api, items: attachments)
              }
              if let run = runs[item.id] {
                let parts: [String] = {
                  var list: [String] = []
                  if run.callCount > 0 { list.append(tr("%@ 次调用", run.callCount)) }
                  if let elapsed = run.elapsedText { list.append(elapsed) }
                  list.append(tr("查看执行"))
                  return list
                }()
                NavigationLink(
                  value: Screen.goal(
                    goal.id, project: goal.project, turnId: run.id, showTools: run.callCount > 0)
                ) {
                  HStack(spacing: Deernova.space2) {
                    Image(systemName: "wrench.adjustable").font(.caption2)
                    ForEach(parts, id: \.self) { part in
                      Text(part)
                    }
                  }
                  .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
                  .padding(.top, 2)
                }
              }
              Group {
                if !goal.isArchived && !closed && item.delivery == nil && item.author == "我" {
                  Button(tr("发给 %@", goal.label)) { change("retry", item) }
                    .font(.caption.weight(.medium)).foregroundStyle(Color.link)
                } else if item.delivery == "failed" {
                  HStack(spacing: Deernova.space2) {
                    Text(tr("执行中断")).foregroundStyle(.danger)
                    if !goal.isArchived && !closed {
                      Button(tr("重新发送")) { change("retry", item) }.foregroundStyle(.ink)
                    }
                  }.font(.caption)
                } else if item.delivery == "running" || item.delivery == "queued" {
                  HStack(spacing: 5) {
                    if item.delivery == "running" {
                      ProgressView().controlSize(.mini).tint(.brand)
                    }
                    Text(
                      item.delivery == "running"
                        ? tr("%@ 正在处理", goal.label) : tr("等待 %@ 空闲", goal.label)
                    )
                  }
                  .font(.caption)
                  .foregroundStyle(item.delivery == "running" ? .brand : .inkTertiary)
                }
              }.disabled(board.working)
            }
            .padding(.bottom, hasNext ? 12 : 0)
          }
          .background(alignment: .topLeading) {
            if hasNext {
              Capsule()
                .fill(.line)
                .frame(width: Deernova.strokeLine)
                .padding(.top, Deernova.iconSizeLg + 5)
                .padding(.bottom, 4)
                .frame(width: Deernova.iconSizeLg)
            }
          }
        }
      }
      if !goal.isArchived && !closed {
        Button(action: reply) {
          Text((replies.last ?? root).replyHint)
            .font(.footnote).foregroundStyle(.inkTertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, Deernova.iconSizeLg + Deernova.space2)
            .padding(.vertical, 2)
            .contentShape(.rect)
        }
        .disabled(board.working)
      }
    }
    .buttonStyle(.plain)
    .padding(.vertical, Deernova.space3)
  }
}
