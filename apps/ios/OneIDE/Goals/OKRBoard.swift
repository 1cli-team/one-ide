import SwiftUI

struct OKRBoard: View {
  let goal: Goal
  let turns: [ExecutionTurn]
  let commentCounts: [String: Int]
  @Binding var expandedKeys: Set<String>
  @Binding var decisionExpanded: Bool
  let hasDraft: (OKRTarget) -> Bool
  let comment: (OKRTarget) -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var results: [GoalOKR.Result] { goal.okr?.keyResults ?? [] }

  private var previous: (Int, String)? {
    for turn in turns where turn.source != "comment" {
      if let event = turn.events?.last(where: { $0.isSummary && !$0.text.isEmpty }) {
        return (turn.turn, event.text)
      }
    }
    return nil
  }

  private var hasContent: Bool {
    goal.okr?.recentFailures != nil || goal.okr?.unfinishedTurn != nil
      || goal.okr?.summary != nil
      || !results.isEmpty
      || previous != nil
  }

  var body: some View {
    if hasContent {
      VStack(alignment: .leading, spacing: Deernova.space5) {
        notices
        if let summary = goal.okr?.summary {
          briefingCard(summary, needsReview: goal.okr?.summaryNeedsReview == true)
        } else if results.isEmpty, let (number, text) = previous {
          previousSummaryCard(turn: number, text: text)
        }
        if !results.isEmpty {
          keyResultsSection
        }
      }
      .padding(.top, Deernova.space2)
      .padding(.bottom, Deernova.space4)
    }
  }

  @Environment(\.dynamicTypeSize) private var noticeTypeSize

  @ViewBuilder private var notices: some View {
    let lastSummary = goal.okr?.summary == nil && results.isEmpty ? previous : nil
    let unfinished = goal.okr?.unfinishedTurn
    let pending = unfinished?.turn != lastSummary?.0 ? unfinished : nil
    if let failures = goal.okr?.recentFailures {
      notice(
        failures.count == 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count),
        shortTitle: failures.count == 1 ? tr("失败") : tr("%@ 次失败", failures.count),
        turn: failures.turn, failure: true,
        preview: pending?.turn == failures.turn ? pending?.events.last?.text : nil)
    }
    if let pending, pending.turn != goal.okr?.recentFailures?.turn {
      notice(
        pending.status == "interrupted" ? tr("中断前的记录") : tr("失败前的记录"),
        shortTitle: pending.status == "interrupted" ? tr("已中断") : tr("失败前的记录"),
        turn: pending.turn, preview: pending.events.last?.text)
    }
  }

  @ViewBuilder private func notice(
    _ title: String, shortTitle: String, turn: Int, failure: Bool = false, preview: String?
  ) -> some View {
    // Only omit the preview if its source can still be opened.
    let linked = turns.contains { $0.turn == turn }
    let compact = goal.approval != nil && noticeTypeSize.isAccessibilitySize && linked
    let heading = HStack(spacing: Deernova.space2) {
      Text(compact ? shortTitle : title).font(.footnote.weight(failure ? .medium : .regular))
        .monospacedDigit().foregroundStyle(failure ? Color.ink : Color.inkSecondary)
        .accessibilityHidden(linked)
      source(turn).fixedSize()
        .accessibilityLabel(tr("%@，来源第 %@ 轮", title, turn))
        .accessibilityValue(compact ? preview ?? "" : "")
    }
    if let preview, !compact {
      let detail = Text(preview).font(.footnote).foregroundStyle(.inkSecondary).lineLimit(2)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: Deernova.space2) {
          heading
          detail
        }
        VStack(alignment: .leading, spacing: 0) {
          heading
          detail
        }
      }
    } else {
      heading
    }
  }

  private func previousSummaryCard(turn: Int, text: String) -> some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(tr("最近一次总结")).font(.footnote.weight(.medium)).foregroundStyle(.inkSecondary)
        Spacer(minLength: 0)
        source(turn, compact: true)
      }
      Text(text)
        .font(.subheadline)
        .lineSpacing(4)
        .foregroundStyle(.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 15)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
    .overlay(
      RoundedRectangle(cornerRadius: Deernova.cardRadius)
        .strokeBorder(.line, lineWidth: Deernova.strokeLine)
    )
  }

  private func briefingCard(_ summary: GoalOKR.Summary, needsReview: Bool) -> some View {
    let progressTarget = OKRTarget(
      kind: "summary", key: "progress", version: summary.version, text: summary.progress)
    let nextFocusTarget = OKRTarget(
      kind: "summary", key: "nextFocus", version: summary.version, text: summary.nextFocus)
    let decisionTarget = OKRTarget(
      kind: "summary", key: "decision", version: summary.version, text: summary.decision)
    let showNextFocus = keepSlot(nextFocusTarget)
    let showDecision = keepSlot(decisionTarget)
    let showProgress = keepSlot(progressTarget) || (!showNextFocus && !showDecision)
    let decisionForceOpen =
      (commentCounts[decisionTarget.id] ?? 0) > 0
      || (!goal.isArchived && hasDraft(decisionTarget))
      || summary.decision.isEmpty
    let isDecisionOpen = decisionExpanded || decisionForceOpen
    let progressComments = commentCounts[progressTarget.id] ?? 0
    let nextComments = commentCounts[nextFocusTarget.id] ?? 0
    let decisionComments = commentCounts[decisionTarget.id] ?? 0
    let canCommentAny =
      !goal.isArchived
      && (!summary.progress.isEmpty || !summary.nextFocus.isEmpty || !summary.decision.isEmpty)

    return VStack(alignment: .leading, spacing: Deernova.space3) {
      HStack(spacing: Deernova.space2) {
        Text(needsReview ? tr("上次摘要") : tr("当前现状"))
          .font(.footnote.weight(.medium)).foregroundStyle(.inkSecondary)
        if needsReview {
          Text(tr("关键结果有更新"))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.inkSecondary)
            .padding(.horizontal, 6)
            .frame(height: 18)
            .background(.fillSelected, in: Capsule())
        }
        Spacer(minLength: 0)
        source(summary.turn, compact: true)
        if canCommentAny {
          Menu {
            if !summary.progress.isEmpty {
              Button {
                comment(progressTarget)
              } label: {
                Label(tr("评论进展"), systemImage: "text.bubble")
              }
            }
            if !summary.nextFocus.isEmpty {
              Button {
                comment(nextFocusTarget)
              } label: {
                Label(tr("评论下一步"), systemImage: "arrow.right")
              }
            }
            if !summary.decision.isEmpty {
              Button {
                comment(decisionTarget)
              } label: {
                Label(tr("评论取舍"), systemImage: "text.bubble")
              }
            }
          } label: {
            Image(systemName: "text.bubble")
              .font(.caption)
              .foregroundStyle(.inkTertiary)
              .frame(width: Deernova.hitMin, height: Deernova.hitMin, alignment: .trailing)
              .contentShape(.rect)
          }
          .padding(.vertical, -10)
          .accessibilityLabel(tr("评论"))
        }
      }

      if showProgress {
        VStack(alignment: .leading, spacing: Deernova.space1) {
          Text(summary.progress.isEmpty ? "—" : summary.progress)
            .font(.subheadline)
            .lineSpacing(4)
            .foregroundStyle(summary.progress.isEmpty ? .inkTertiary : .ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
          if progressComments > 0 && !goal.isArchived {
            inlineCommentBadge(count: progressComments, target: progressTarget)
          } else if summary.progress.isEmpty && !goal.isArchived && hasDraft(progressTarget) {
            resumeDraftButton(progressTarget)
          }
        }
        .contextMenu {
          if !goal.isArchived && !summary.progress.isEmpty {
            Button {
              comment(progressTarget)
            } label: {
              Label(tr("评论进展"), systemImage: "text.bubble")
            }
          }
        }
        .id(progressTarget.id)
      }

      if showNextFocus {
        Divider()
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 5) {
            Image(systemName: "arrow.right").font(.caption2)
            Text(tr("下一步")).font(.caption.weight(.medium))
            Spacer(minLength: 0)
            if nextComments > 0 && !goal.isArchived {
              inlineCommentBadge(count: nextComments, target: nextFocusTarget)
            }
          }
          .foregroundStyle(.inkSecondary)

          Text(summary.nextFocus.isEmpty ? "—" : summary.nextFocus)
            .font(.footnote)
            .lineSpacing(3)
            .foregroundStyle(summary.nextFocus.isEmpty ? .inkTertiary : .ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)

          if summary.nextFocus.isEmpty && !goal.isArchived && hasDraft(nextFocusTarget) {
            resumeDraftButton(nextFocusTarget)
          }
        }
        .contextMenu {
          if !goal.isArchived && !summary.nextFocus.isEmpty {
            Button {
              comment(nextFocusTarget)
            } label: {
              Label(tr("评论下一步"), systemImage: "text.bubble")
            }
          }
        }
        .id(nextFocusTarget.id)
      }

      if showDecision {
        Divider()
        VStack(alignment: .leading, spacing: Deernova.space1) {
          Button {
            toggleDecision()
          } label: {
            HStack(spacing: 6) {
              Image(systemName: isDecisionOpen ? "chevron.down" : "chevron.right")
                .font(.caption2)
              Text(tr("取舍")).font(.caption)
              if !isDecisionOpen {
                Text(summary.decision)
                  .font(.caption)
                  .lineLimit(1)
              }
              Spacer(minLength: 0)
              if decisionComments > 0 && !goal.isArchived && !isDecisionOpen {
                HStack(spacing: 3) {
                  Image(systemName: "text.bubble")
                  Text("\(decisionComments)").monospacedDigit()
                }
                .font(.caption2)
                .foregroundStyle(.inkSecondary)
              }
            }
            .foregroundStyle(.inkTertiary)
            .frame(minHeight: 28, alignment: .leading)
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityValue(tr(isDecisionOpen ? "已展开" : "已收起"))

          if isDecisionOpen {
            Text(summary.decision.isEmpty ? "—" : summary.decision)
              .font(.footnote)
              .lineSpacing(3)
              .foregroundStyle(summary.decision.isEmpty ? .inkTertiary : .inkSecondary)
              .frame(maxWidth: .infinity, alignment: .leading)
              .fixedSize(horizontal: false, vertical: true)
            if !goal.isArchived {
              if !summary.decision.isEmpty {
                inlineCommentBadge(count: decisionComments, target: decisionTarget, showLabel: true)
              } else if hasDraft(decisionTarget) {
                resumeDraftButton(decisionTarget)
              }
            }
          }
        }
        .contextMenu {
          if !goal.isArchived && !summary.decision.isEmpty {
            Button {
              comment(decisionTarget)
            } label: {
              Label(tr("评论取舍"), systemImage: "text.bubble")
            }
          }
        }
        .id(decisionTarget.id)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 15)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
    .overlay(
      RoundedRectangle(cornerRadius: Deernova.cardRadius)
        .strokeBorder(.line, lineWidth: Deernova.strokeLine)
    )
  }

  private func keepSlot(_ target: OKRTarget) -> Bool {
    !target.text.isEmpty
      || (!goal.isArchived && hasDraft(target))
      || (commentCounts[target.id] ?? 0) > 0
  }

  private var keyResultsSection: some View {
    let risk = results.filter { $0.status == "at_risk" }.count
    let met = results.filter { $0.status == "achieved" }.count
    let allMet = met == results.count
    let fraction = results.isEmpty ? 0 : CGFloat(met) / CGFloat(results.count)

    return VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(tr("关键结果")).font(.footnote.weight(.medium)).foregroundStyle(.inkSecondary)
        Spacer(minLength: 0)
        if risk > 0 {
          HStack(spacing: 4) {
            Image(systemName: "exclamationmark.triangle").font(.caption2)
            Text(tr("%@ 项有风险", risk))
          }
          .font(.caption.weight(.medium)).monospacedDigit()
          .foregroundStyle(.warning)
        }
        Text("\(met) / \(results.count)")
          .font(.caption.weight(allMet ? .medium : .regular)).monospacedDigit()
          .foregroundStyle(allMet ? .success : .inkSecondary)
        ZStack(alignment: .leading) {
          Capsule().fill(.line)
          Capsule()
            .fill(allMet ? Color.success : Color.inkSecondary)
            .frame(width: 44 * fraction)
        }
        .frame(width: 44, height: 3)
        .accessibilityHidden(true)
      }
      .padding(.horizontal, 2)

      VStack(alignment: .leading, spacing: 0) {
        ForEach(Array(results.enumerated()), id: \.element.id) { index, result in
          if index > 0 {
            Divider().padding(.leading, 42)
          }
          keyResultRow(result)
        }
      }
      .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
      .overlay(
        RoundedRectangle(cornerRadius: Deernova.cardRadius)
          .strokeBorder(.line, lineWidth: Deernova.strokeLine)
      )
    }
  }

  private func keyResultRow(_ result: GoalOKR.Result) -> some View {
    let target = result.commentTarget
    let expanded = expandedKeys.contains(result.key)
    let count = commentCounts[target.id] ?? 0
    let turn = turns.first(where: { $0.turn == result.turn })

    return VStack(alignment: .leading, spacing: 0) {
      Button {
        toggle(result.key)
      } label: {
        HStack(alignment: .top, spacing: 10) {
          resultGlyph(result.status)
            .frame(width: 18, height: 18)
            .padding(.top, 2)

          VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text(result.description)
                .font(.subheadline.weight(result.status == "achieved" ? .regular : .medium))
                .foregroundStyle(result.status == "achieved" ? .inkSecondary : .ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 4)
              Image(systemName: expanded ? "chevron.down" : "chevron.right")
                .font(.caption2)
                .foregroundStyle(.inkTertiary)
            }

            if result.status == "at_risk" {
              Text(tr("有风险"))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.warning)
                .padding(.horizontal, 6)
                .frame(height: 18)
                .background(.warningSoft, in: RoundedRectangle(cornerRadius: 4))
            }

            if !result.progress.isEmpty {
              Text(result.progress)
                .font(.footnote).monospacedDigit()
                .lineSpacing(2)
                .foregroundStyle(result.status == "achieved" ? .inkTertiary : .inkSecondary)
                .lineLimit(expanded ? nil : 2)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            }

            if !expanded && count > 0 {
              HStack(spacing: 4) {
                Image(systemName: "text.bubble")
                Text("\(count)").monospacedDigit()
              }
              .font(.caption2)
              .foregroundStyle(.inkTertiary)
              .padding(.top, 2)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityValue(tr(expanded ? "已展开" : "已收起"))

      if expanded {
        VStack(alignment: .leading, spacing: Deernova.space2) {
          if !result.target.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: Deernova.gapInline) {
              Text(tr("目标值")).font(.caption).foregroundStyle(.inkTertiary).fixedSize()
              Text(result.target)
                .font(.caption).monospacedDigit()
                .foregroundStyle(.inkTertiary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }

          if turn != nil || !goal.isArchived {
            HStack(spacing: Deernova.space4) {
              if let turn {
                NavigationLink(
                  value: Screen.goal(goal.id, project: goal.project, turnId: turn.id)
                ) {
                  HStack(spacing: 4) {
                    Text(tr("第 %@ 轮", result.turn))
                    Image(systemName: "arrow.up.right").font(.caption2)
                  }
                  .font(.caption.monospacedDigit())
                  .foregroundStyle(.inkSecondary)
                  .frame(minHeight: Deernova.hitMin, alignment: .leading)
                  .contentShape(.rect)
                }
                .buttonStyle(.plain)
              }
              if !goal.isArchived {
                Button {
                  comment(target)
                } label: {
                  HStack(spacing: 4) {
                    Image(systemName: "text.bubble").font(.caption2)
                    Text(tr("评论"))
                    if count > 0 {
                      Text("\(count)").monospacedDigit()
                    }
                  }
                  .font(.caption)
                  .foregroundStyle(.inkSecondary)
                  .frame(minHeight: Deernova.hitMin, alignment: .leading)
                  .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tr("评论 %@", target.text))
              }
              Spacer(minLength: 0)
            }
            .padding(.vertical, -8)
          }
        }
        .padding(.leading, 42)
        .padding(.trailing, 14)
        .padding(.bottom, 12)
      }
    }
    .contextMenu {
      if !goal.isArchived {
        Button {
          comment(target)
        } label: {
          Label(tr("评论"), systemImage: "text.bubble")
        }
      }
    }
    .id(target.id)
  }

  @ViewBuilder private func resultGlyph(_ status: String) -> some View {
    switch status {
    case "achieved":
      Image(systemName: "checkmark.circle")
        .font(.system(size: 16, weight: .regular))
        .foregroundStyle(.success)
    case "at_risk":
      Image(systemName: "exclamationmark.triangle")
        .font(.system(size: 15, weight: .regular))
        .foregroundStyle(.warning)
    default:
      ZStack {
        Circle().strokeBorder(.lineControl, lineWidth: 1.5).frame(width: 14, height: 14)
        Circle().fill(.inkSecondary).frame(width: 4, height: 4)
      }
    }
  }

  private func toggle(_ key: String) {
    let apply = {
      if expandedKeys.contains(key) {
        expandedKeys.remove(key)
      } else {
        expandedKeys.insert(key)
      }
    }
    if reduceMotion {
      apply()
    } else {
      withAnimation(.easeOut(duration: Deernova.durationBase), apply)
    }
  }

  private func toggleDecision() {
    let apply = { decisionExpanded.toggle() }
    if reduceMotion {
      apply()
    } else {
      withAnimation(.easeOut(duration: Deernova.durationBase), apply)
    }
  }

  private func inlineCommentBadge(
    count: Int, target: OKRTarget, showLabel: Bool = false
  ) -> some View {
    Button {
      comment(target)
    } label: {
      HStack(spacing: 4) {
        Image(systemName: "text.bubble").font(.caption2)
        if showLabel { Text(tr("评论")) }
        if count > 0 { Text("\(count)").monospacedDigit() }
      }
      .font(.caption)
      .foregroundStyle(.inkSecondary)
      .padding(.vertical, 4)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(tr("评论 %@", target.text))
  }

  private func resumeDraftButton(_ target: OKRTarget) -> some View {
    Button {
      comment(target)
    } label: {
      Text(tr("继续草稿")).font(.caption).foregroundStyle(.inkSecondary)
        .frame(minHeight: Deernova.hitMin, alignment: .leading).contentShape(.rect)
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder private func source(
    _ number: Int, tint: Color = .inkTertiary, compact: Bool = false
  ) -> some View {
    if let turn = turns.first(where: { $0.turn == number }) {
      NavigationLink(value: Screen.goal(goal.id, project: goal.project, turnId: turn.id)) {
        Text("#\(number)").font(.caption.monospacedDigit()).foregroundStyle(tint)
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin, alignment: .trailing)
          .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .padding(.vertical, compact ? -10 : 0)
      .accessibilityLabel(tr("第 %@ 轮", number))
    }
  }
}
