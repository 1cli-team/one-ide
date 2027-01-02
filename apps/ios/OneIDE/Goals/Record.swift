import SwiftUI

/// Keep related items together when the two columns no longer fit.
struct GoalInfoRow<Leading: View, Trailing: View>: View {
  let leading: Leading
  let trailing: Trailing

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 0) {
        leading
        Spacer(minLength: Deernova.space2)
        trailing
      }
      VStack(alignment: .leading, spacing: 0) {
        leading
        trailing
      }
    }
  }
}

struct EntryTime: View {
  @Environment(\.goalDay) private var today
  let created: TimeInterval
  var body: some View {
    Text(formatTimestamp(Date(timeIntervalSince1970: created), today: today))
      .monospacedDigit()
      .fixedSize(horizontal: false, vertical: true)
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
          .resizable().scaledToFit().fontWeight(.medium)
          .frame(width: 14, height: 14)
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

private struct TurnCitation: View {
  let quoted: OKRTarget
  let board: GoalOKR?
  @State private var reading = false
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    Button {
      reading = true
    } label: {
      HStack(spacing: Deernova.space1) {
        Text(tr("核对评论引用"))
        Image(systemName: "chevron.right").font(.caption).accessibilityHidden(true)
      }
      .font(.footnote).foregroundStyle(.ink)
      .frame(minHeight: Deernova.hitMin).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .sheet(isPresented: $reading) {
      GoalDetailReader(title: tr("核对评论引用")) {
        let current = board?.currentTarget(for: quoted)
        let summary = quoted.kind == "summary"
        let title = quoted.pointsToPreviousSummary(in: board) ? tr("上次摘要") : tr("当前值")
        let turn =
          summary ? board?.summary?.turn : board?.keyResults.first { $0.key == quoted.key }?.turn
        VStack(alignment: .leading, spacing: Deernova.space2) {
          if let turn {
            Text(title + " · " + tr("第 %@ 轮", turn)).font(.caption).foregroundStyle(.inkSecondary)
          } else {
            Text(title).font(.caption).foregroundStyle(.inkSecondary)
          }
          Text(current?.citation(in: board) ?? (turn == nil ? "—" : tr("此项已清空")))
          Divider().padding(.vertical, Deernova.space2)
          Text(tr("评论引用")).font(.caption).foregroundStyle(.inkSecondary)
          Text(quoted.citation(in: board))
            .anchorPreference(key: GoalQuoteBounds.self, value: .bounds) { $0 }
        }.foregroundStyle(.ink)
      }.presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
    }
  }
}

struct TurnBody: View {
  @Environment(\.goalDay) private var today
  let item: ExecutionTurn
  let quoted: OKRTarget?
  let board: GoalOKR?
  let waiting: Bool
  var onOpenTools: (() -> Void)? = nil
  var onRetry: (() -> Void)? = nil
  var retrying = false
  private var isCommentTurn: Bool { item.source == "comment" }
  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space4) {
      if !item.prompt.isEmpty || quoted != nil {
        VStack(alignment: .leading, spacing: Deernova.space1) {
          Text(tr("本轮输入")).font(.caption.weight(.medium)).foregroundStyle(.inkTertiary)
          if !item.prompt.isEmpty { CollapsibleText(text: item.prompt, lineLimit: 3) }
          if let quoted { TurnCitation(quoted: quoted, board: board) }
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
              eventRow(ev).padding(.vertical, 7)
              if ev.id != events.last?.id { Divider() }
            }
            if item.status == "in_progress" {
              activity(tr("正在继续推进…"), tools: onOpenTools).padding(.top, Deernova.space2)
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
            activity(tr("等待回复…"))
          } else if item.error.isEmpty {
            Text(tr("本轮无文字回复")).font(.footnote).foregroundStyle(.inkTertiary)
          }
        } else if item.status == "in_progress" {
          activity(tr("正在推进，关键记录将实时同步"), tools: onOpenTools)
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

  @ViewBuilder private func activity(_ running: String, tools open: (() -> Void)? = nil)
    -> some View
  {
    let status = HStack(spacing: Deernova.space2) {
      if waiting {
        Text(tr("等待授权")).foregroundStyle(.warning)
      } else {
        WorkingLoader(size: Deernova.iconSizeMd).foregroundStyle(.brand)
        Text(running).foregroundStyle(.brand)
      }
    }.font(.footnote)
    if let open {
      let tools = Button(
        item.callCount > 0 ? tr("查看执行过程 (%@)", item.callCount) : tr("查看执行过程"),
        action: open
      ).font(.footnote).foregroundStyle(Color.link)
      GoalInfoRow(leading: status, trailing: tools)
    } else {
      status
    }
  }

  private func eventRow(_ event: TurnEvent) -> some View {
    let clock = Text(event.clockText(today: today))
      .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
    let kind = Text(event.kindLabel)
      .font(.caption.weight(event.isSummary ? .medium : .regular))
      .foregroundStyle(event.isSummary ? .ink : .inkTertiary)
    let content = Text(event.text)
      .font(.callout.weight(event.isSummary ? .medium : .regular))
      .foregroundStyle(.ink).textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
    return ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
        clock
        kind
        content
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        Text("\(clock)  \(kind)").font(.caption)
        content
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct TurnRow: View {
  @Environment(\.goalDay) private var today
  let item: ExecutionTurn
  let goal: Goal
  let count: Int
  let open: () -> Void
  @Environment(\.dynamicTypeSize) private var typeSize

  @ViewBuilder private var indicators: some View {
    if item.status != "completed" {
      let waiting = item.status == "in_progress" && goal.approval != nil
      Text(waiting ? tr("等待授权") : item.outcome).foregroundStyle(.ink)
    }
    if item.source == "comment" || count > 0 {
      Image(systemName: "text.bubble").accessibilityLabel(tr("评论"))
      if count > 0 { Text(count.formatted()) }
    }
  }

  var body: some View {
    let number = Text(verbatim: "#\(item.turn)").monospacedDigit()
    let preview = Text(item.preview).font(.subheadline).foregroundStyle(.ink)
    let time = Text(item.clockText(calendar: today.calendar)).monospacedDigit()
    Button(action: open) {
      Group {
        if typeSize.isAccessibilitySize {
          VStack(alignment: .leading, spacing: Deernova.space1) {
            GoalInfoRow(leading: number, trailing: time)
            HStack(spacing: Deernova.space2) { indicators }
            preview.lineLimit(2)
          }.padding(.vertical, Deernova.space2)
        } else {
          HStack(spacing: Deernova.space2) {
            number.fixedSize()
            preview.lineLimit(1)
            Spacer(minLength: 0)
            indicators.fixedSize()
            time.fixedSize()
          }
        }
      }
      .font(.caption).foregroundStyle(.inkTertiary)
      .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
      .contentShape(.rect)
    }.buttonStyle(.plain)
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
  let turnsByComment: [String: [ExecutionTurn]]
  let openRun: (ExecutionTurn) -> Void
  let reveal: (OKRTarget) -> Void
  let reply: () -> Void
  static func runAnchor(_ id: String) -> String { "comment-run-" + id }

  private func runButton(_ run: ExecutionTurn) -> some View {
    let counts = [run.callCount > 0 ? formatCallCount(run.callCount) : nil, run.elapsedText]
      .compactMap { $0 }
    let number = tr("第 %@ 轮", run.turn)
    let repeated = (turnsByComment[run.commentId ?? ""]?.count ?? 0) > 1
    let details = repeated ? [number, run.outcome] : counts
    let title = tr("查看执行")
    let metrics = HStack(spacing: Deernova.space2) {
      ForEach(details, id: \.self) { Text($0) }
    }
    return Button {
      openRun(run)
    } label: {
      HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
        Image(systemName: "wrench.adjustable").font(.caption2)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: Deernova.space2) {
            if !details.isEmpty { metrics }
            Text(title)
          }.fixedSize()
          if details.count > 1 {
            VStack(alignment: .leading, spacing: 0) {
              metrics
              Text(title)
            }.fixedSize()
          }
          VStack(alignment: .leading, spacing: 0) {
            ForEach(details, id: \.self) { Text($0) }
            Text(title)
          }.fixedSize(horizontal: false, vertical: true)
        }
      }
      .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
      .padding(.top, 2)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(([number, run.outcome] + counts + [title]).joined(separator: " "))
    .id(Self.runAnchor(run.id))
  }

  private var closed: Bool { root.resolved == 1 }
  private func change(_ action: String, _ item: Entry) {
    board.action("/comments/" + action, ["id": goal.id, "comment": item.id])
  }

  private func messageHeader(_ item: Entry) -> some View {
    let author = Text(agentDisplayName(item.author))
      .font(.footnote.weight(.medium)).foregroundStyle(.ink)
    let time = EntryTime(created: item.created).font(.caption).foregroundStyle(.inkTertiary)
    let action = Group {
      if item.id == root.id && !goal.isArchived {
        Button {
          change(closed ? "reopen" : "resolve", root)
        } label: {
          Image(systemName: closed ? "arrow.uturn.backward" : "checkmark")
            .font(.caption.weight(.medium))
            .foregroundStyle(.inkTertiary)
            .frame(minWidth: 32, minHeight: 22)
            .contentShape(.rect)
        }
        .accessibilityLabel(closed ? tr("重新打开讨论") : tr("解决讨论"))
        .disabled(board.working)
      }
    }
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        author
        time
        Spacer(minLength: 0)
        action
      }
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 6) {
          author
          Spacer(minLength: 0)
          action
        }
        time
      }
    }
    .frame(minHeight: 22)
  }

  private func attachedRuns(for messages: [Entry]) -> [String: [ExecutionTurn]] {
    var result: [String: [ExecutionTurn]] = [:]
    for i in messages.indices {
      let msg = messages[i]
      guard let runs = turnsByComment[msg.id] else { continue }
      let next = i + 1 < messages.count ? messages[i + 1] : nil
      for run in runs {
        if let next, next.author != "我", result[next.id] == nil,
          next.created >= run.timestamp - 2,
          run.ended.map({ next.created <= Double($0) / 1000 + 5 }) ?? true
        {
          result[next.id] = [run]
        } else {
          result[msg.id, default: []].append(run)
        }
      }
    }
    return result
  }
  var body: some View {
    let messages = [root] + replies
    let runs = attachedRuns(for: messages)
    VStack(alignment: .leading, spacing: Deernova.space2) {
      if let target = root.okrTarget {
        Button {
          reveal(target)
        } label: {
          HStack(alignment: .top) {
            Text(target.commentCitation(in: goal.okr)).multilineTextAlignment(.leading).fixedSize(
              horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Image(systemName: "arrow.up")
          }.font(.footnote).foregroundStyle(.inkSecondary)
            .padding(.leading, Deernova.space2).overlay(alignment: .leading) {
              Rectangle().fill(.lineControl).frame(width: 1)
            }
            .frame(minHeight: Deernova.hitMin)
        }.buttonStyle(.plain).accessibilityHint(
          target.pointsToPreviousSummary(in: goal.okr) ? tr("查看上次摘要") : tr("查看当前值"))
      } else if let quote = root.quote ?? context {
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
              messageHeader(item)
              if !item.body.isEmpty {
                CollapsibleContent(lineLimit: 5) {
                  ReportText(bodyText: item.body).font(.callout).textSelection(.enabled)
                }
              }
              if let attachments = item.attachments, !attachments.isEmpty {
                SavedAttachmentStrip(api: board.api, items: attachments)
              }
              ForEach(runs[item.id] ?? []) { run in
                runButton(run)
              }
              Group {
                if item.delivery == "failed" {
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
