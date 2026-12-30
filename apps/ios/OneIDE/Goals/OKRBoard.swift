import SwiftUI

struct OKRBoard: View {
  let goal: Goal
  let turns: [ExecutionTurn]
  let commentCounts: [String: Int]
  @Binding var expandedKeys: Set<String>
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
      VStack(alignment: .leading, spacing: Deernova.space4) {
        notices

        if let summary = goal.okr?.summary {
          summaryCard(summary, needsReview: goal.okr?.summaryNeedsReview == true)
        } else if results.isEmpty, let (number, text) = previous {
          previousSummaryCard(turn: number, text: text)
        }
        if !results.isEmpty {
          keyResultsSection
        }
      }
      .padding(.top, Deernova.space3)
      .padding(.bottom, Deernova.space3)
    }
  }

  @ViewBuilder private var notices: some View {
    let lastSummary = goal.okr?.summary == nil && results.isEmpty ? previous : nil
    let unfinished = goal.okr?.unfinishedTurn
    let pending = unfinished?.turn != lastSummary?.0 ? unfinished : nil
    if let failures = goal.okr?.recentFailures {
      notice(
        failures.count == 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count),
        turn: failures.turn, failure: true, preview: pending?.turn == failures.turn ? pending : nil)
    }
    if let pending, pending.turn != goal.okr?.recentFailures?.turn {
      notice(
        pending.status == "interrupted" ? tr("中断前的记录") : tr("失败前的记录"),
        turn: pending.turn, preview: pending)
    }
  }

  @ViewBuilder private func notice(
    _ title: String, turn: Int, failure: Bool = false, preview: GoalOKR.UnfinishedTurn?
  ) -> some View {
    let heading = HStack(spacing: Deernova.space2) {
      Text(title).font(.footnote.weight(failure ? .medium : .regular))
        .monospacedDigit().foregroundStyle(failure ? Color.ink : Color.inkSecondary)
        .accessibilityHidden(turns.contains { $0.turn == turn })
      source(turn).fixedSize()
        .accessibilityLabel(tr("%@，来源第 %@ 轮", title, turn))
    }
    if let last = preview?.events.last {
      let detail = Text(last.text).font(.footnote).foregroundStyle(.inkSecondary).lineLimit(2)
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
        Text(tr("最近一次总结")).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
        Spacer(minLength: 0)
        source(turn, compact: true)
      }
      Text(text).font(.subheadline).foregroundStyle(.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
    .overlay(
      RoundedRectangle(cornerRadius: Deernova.cardRadius)
        .strokeBorder(.line, lineWidth: Deernova.strokeLine)
    )
  }

  private func summaryCard(_ summary: GoalOKR.Summary, needsReview: Bool) -> some View {
    let progressTarget = OKRTarget(
      kind: "summary", key: "progress", version: summary.version, text: summary.progress)
    let nextFocusTarget = OKRTarget(
      kind: "summary", key: "nextFocus", version: summary.version, text: summary.nextFocus)
    let decisionTarget = OKRTarget(
      kind: "summary", key: "decision", version: summary.version, text: summary.decision)
    let showNextFocus = keepSlot(nextFocusTarget)
    let showDecision = keepSlot(decisionTarget)
    let showProgress = keepSlot(progressTarget) || (!showNextFocus && !showDecision)

    return VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(needsReview ? tr("上次摘要") : tr("当前现状"))
          .font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
        if needsReview {
          tag(tr("关键结果有更新"), tone: .inkSecondary, background: .fillSelected, showsDot: false)
        }
        Spacer(minLength: 0)
        source(summary.turn, compact: true)
      }

      if showProgress {
        HStack(alignment: .top, spacing: Deernova.space2) {
          VStack(alignment: .leading, spacing: Deernova.space1) {
            Text(summary.progress.isEmpty ? "—" : summary.progress)
              .font(.subheadline)
              .foregroundStyle(summary.progress.isEmpty ? .inkTertiary : .ink)
              .fixedSize(horizontal: false, vertical: true)
            if summary.progress.isEmpty && !goal.isArchived && hasDraft(progressTarget) {
              resumeDraftButton(progressTarget)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          if !summary.progress.isEmpty {
            discuss(progressTarget, compactTop: true)
          }
        }
        .id(progressTarget.id)
      }

      if showNextFocus || showDecision {
        Divider().padding(.vertical, 2)
        VStack(alignment: .leading, spacing: Deernova.space2) {
          if showNextFocus {
            summaryRow(
              target: nextFocusTarget,
              icon: "arrow.right",
              labelTone: .inkSecondary,
              valueTone: .ink
            )
          }
          if showDecision {
            summaryRow(
              target: decisionTarget,
              icon: nil,
              labelTone: .inkTertiary,
              valueTone: .inkSecondary
            )
          }
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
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

  private func summaryRow(
    target: OKRTarget, icon: String?, labelTone: Color, valueTone: Color
  ) -> some View {
    HStack(alignment: .top, spacing: Deernova.space2) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 4) {
          if let icon {
            Image(systemName: icon).font(.caption2)
          }
          Text(target.label).font(.caption)
        }
        .foregroundStyle(labelTone)

        Text(target.text.isEmpty ? "—" : target.text)
          .font(.footnote)
          .foregroundStyle(target.text.isEmpty ? .inkTertiary : valueTone)
          .fixedSize(horizontal: false, vertical: true)

        if target.text.isEmpty && !goal.isArchived && hasDraft(target) {
          resumeDraftButton(target)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if !target.text.isEmpty {
        discuss(target, compactTop: true)
      }
    }
    .id(target.id)
  }

  private var keyResultsSection: some View {
    let risk = results.filter { $0.status == "at_risk" }.count
    let met = results.filter { $0.status == "achieved" }.count
    return VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space3) {
        Text(tr("关键结果")).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
        Spacer(minLength: 0)
        if risk > 0 {
          HStack(spacing: Deernova.space1) {
            Circle().fill(.warning).frame(width: 5, height: 5)
            Text(tr("%@ 项有风险", risk))
          }
          .font(.caption.weight(.medium)).monospacedDigit()
          .foregroundStyle(.warning)
        }
        Text(tr("%@/%@ 已达标", met, results.count))
          .font(.caption.weight(met == results.count ? .medium : .regular))
          .monospacedDigit()
          .foregroundStyle(met == results.count ? .success : .inkTertiary)
      }

      VStack(alignment: .leading, spacing: 0) {
        ForEach(results) { result in
          keyResultRow(result)
        }
      }
    }
  }

  private func keyResultRow(_ result: GoalOKR.Result) -> some View {
    let target = result.commentTarget
    let expanded = expandedKeys.contains(result.key)
    let count = commentCounts[target.id] ?? 0
    let turn = turns.first(where: { $0.turn == result.turn })

    return VStack(alignment: .leading, spacing: 0) {
      Divider()
      VStack(alignment: .leading, spacing: Deernova.space2) {
        Button {
          toggle(result.key)
        } label: {
          HStack(alignment: .top, spacing: Deernova.space2) {
            Circle()
              .fill(statusDotColor(result.status))
              .frame(width: 7, height: 7)
              .padding(.top, 6)

            VStack(alignment: .leading, spacing: 3) {
              Text(result.description)
                .font(.subheadline)
                .foregroundStyle(result.status == "achieved" ? .inkSecondary : .ink)
                .lineLimit(expanded ? nil : 2)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

              if !expanded {
                HStack(spacing: Deernova.space2) {
                  Text(target.label)
                    .font(.caption.weight(result.status == "at_risk" ? .medium : .regular))
                    .foregroundStyle(statusTextColor(result.status))
                    .fixedSize()
                  if !result.progress.isEmpty {
                    Text(result.progress)
                      .font(.caption).monospacedDigit()
                      .foregroundStyle(.inkTertiary)
                      .lineLimit(1)
                  }
                  Spacer(minLength: 0)
                  if count > 0 {
                    HStack(spacing: 3) {
                      Image(systemName: "text.bubble")
                      Text("\(count)")
                    }
                    .font(.caption2).monospacedDigit()
                    .foregroundStyle(.inkSecondary)
                  }
                }
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Image(systemName: expanded ? "chevron.down" : "chevron.right")
              .font(.caption2)
              .foregroundStyle(.inkTertiary)
              .padding(.top, 5)
          }
          .padding(.vertical, 10)
          .frame(minHeight: Deernova.hitMin, alignment: .leading)
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(tr(expanded ? "已展开" : "已收起"))

        if expanded {
          VStack(alignment: .leading, spacing: Deernova.space2) {
            statusTag(result.status, label: target.label)
            if !result.progress.isEmpty || !result.target.isEmpty {
              if result.target.isEmpty {
                Text(result.progress)
                  .font(.footnote).monospacedDigit()
                  .foregroundStyle(.inkSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              } else {
                VStack(alignment: .leading, spacing: Deernova.space1) {
                  if !result.progress.isEmpty {
                    metricLine(label: tr("当前"), value: result.progress)
                  }
                  metricLine(label: tr("目标值"), value: result.target)
                }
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
              .padding(.vertical, -6)
            }
          }
          .padding(.leading, 15)
          .padding(.bottom, Deernova.space3)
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
    }
    .id(target.id)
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

  private func statusDotColor(_ status: String) -> Color {
    switch status {
    case "at_risk": .ink
    case "achieved": .inkSecondary
    default: .inkTertiary
    }
  }

  private func statusTextColor(_ status: String) -> Color {
    switch status {
    case "at_risk": .ink
    case "achieved": .inkSecondary
    default: .inkSecondary
    }
  }

  private func metricLine(label: String, value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: Deernova.gapInline) {
      Text(label).font(.caption).foregroundStyle(.inkTertiary).fixedSize()
      Text(value).font(.footnote).monospacedDigit().foregroundStyle(.inkSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func statusTag(_ status: String, label: String) -> some View {
    switch status {
    case "at_risk":
      tag(label, tone: .ink, background: .fillSelected, showsDot: true)
    case "achieved":
      tag(label, tone: .inkSecondary, background: .fillSelected, showsDot: true)
    default:
      tag(label, tone: .inkSecondary, background: .fillSelected, showsDot: true)
    }
  }

  private func tag(_ text: String, tone: Color, background: Color, showsDot: Bool) -> some View {
    HStack(spacing: Deernova.space1) {
      if showsDot { Circle().frame(width: 5, height: 5) }
      Text(text)
    }
    .font(.system(size: Deernova.tagFontSize, weight: .medium))
    .foregroundStyle(tone)
    .padding(.horizontal, Deernova.tagPaddingX)
    .frame(height: Deernova.tagHeight)
    .background(
      background, in: .rect(cornerRadius: min(Deernova.tagRadius, Deernova.tagHeight / 2)))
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

  @ViewBuilder private func discuss(_ target: OKRTarget, compactTop: Bool = false) -> some View {
    if !goal.isArchived {
      let count = commentCounts[target.id] ?? 0
      Button {
        comment(target)
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "text.bubble").font(.caption)
          if count > 0 {
            Text("\(count)").font(.caption2).monospacedDigit()
          }
        }
        .foregroundStyle(count > 0 ? .inkSecondary : .inkTertiary)
        .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin, alignment: .trailing)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .padding(.vertical, compactTop ? -10 : 0)
      .accessibilityLabel(tr("评论 %@", target.text))
    }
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
