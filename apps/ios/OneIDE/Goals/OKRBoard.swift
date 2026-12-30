import SwiftUI

struct OKRBoard: View {
  let goal: Goal
  let turns: [ExecutionTurn]
  let commentCounts: [String: Int]
  let hasDraft: (OKRTarget) -> Bool
  let comment: (OKRTarget) -> Void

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
    goal.okr?.recentFailures != nil
      || goal.okr?.summary != nil
      || !results.isEmpty
      || previous != nil
  }

  var body: some View {
    if hasContent {
      VStack(alignment: .leading, spacing: Deernova.space5) {
        if let failures = goal.okr?.recentFailures {
          failureBanner(failures)
        }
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
      .padding(.bottom, Deernova.space5)
    }
  }

  private func failureBanner(_ failures: GoalOKR.RecentFailures) -> some View {
    HStack(spacing: Deernova.space2) {
      Image(systemName: "exclamationmark.circle").font(.deernovaFootnote)
      Text(failures.count == 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count))
        .font(.deernovaFootnote.weight(.medium)).monospacedDigit()
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      source(failures.turn, tint: .danger, compact: true)
    }
    .foregroundStyle(.danger)
    .padding(.horizontal, Deernova.space3)
    .padding(.vertical, Deernova.space2)
    .background(.dangerSoft, in: RoundedRectangle(cornerRadius: Deernova.bannerRadius))
  }

  private func previousSummaryCard(turn: Int, text: String) -> some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(tr("最近一次总结")).font(.deernovaHeadline).foregroundStyle(.ink)
        Spacer(minLength: 0)
        source(turn, compact: true)
      }
      Text(text).font(.deernovaBody).foregroundStyle(.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, Deernova.cardPaddingX)
    .padding(.vertical, Deernova.cardPaddingY)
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

    return VStack(alignment: .leading, spacing: Deernova.space3) {
      HStack(spacing: Deernova.space2) {
        Text(needsReview ? tr("上次摘要") : tr("当前现状"))
          .font(.deernovaHeadline).foregroundStyle(.ink)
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
              .font(.deernovaBody)
              .foregroundStyle(summary.progress.isEmpty ? .inkTertiary : .ink)
              .fixedSize(horizontal: false, vertical: true)
            if summary.progress.isEmpty && !goal.isArchived && hasDraft(progressTarget) {
              resumeDraftButton(progressTarget)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          if !summary.progress.isEmpty {
            discuss(progressTarget, topAligned: true)
          }
        }
        .id(progressTarget.id)
      }

      if showNextFocus || showDecision {
        Divider()
        VStack(alignment: .leading, spacing: Deernova.space3) {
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
    .padding(.horizontal, Deernova.cardPaddingX)
    .padding(.vertical, Deernova.cardPaddingY)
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
      VStack(alignment: .leading, spacing: Deernova.space1) {
        HStack(spacing: Deernova.space1) {
          if let icon {
            Image(systemName: icon).font(.deernovaCaption)
          }
          Text(target.label).font(.deernovaCaption)
        }
        .foregroundStyle(labelTone)

        Text(target.text.isEmpty ? "—" : target.text)
          .font(.deernovaCallout)
          .foregroundStyle(target.text.isEmpty ? .inkTertiary : valueTone)
          .fixedSize(horizontal: false, vertical: true)

        if target.text.isEmpty && !goal.isArchived && hasDraft(target) {
          resumeDraftButton(target)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if !target.text.isEmpty {
        discuss(target, topAligned: true)
      }
    }
    .id(target.id)
  }

  private var keyResultsSection: some View {
    let risk = results.filter { $0.status == "at_risk" }.count
    let met = results.filter { $0.status == "achieved" }.count
    return VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space3) {
        Text(tr("关键结果")).font(.deernovaHeadline).foregroundStyle(.ink)
        Spacer(minLength: 0)
        if risk > 0 {
          HStack(spacing: Deernova.space1) {
            Circle().fill(.warning).frame(width: 5, height: 5)
            Text(tr("%@ 项有风险", risk))
          }
          .font(.deernovaCaption.weight(.medium)).monospacedDigit()
          .foregroundStyle(.warning)
        }
        Text(tr("%@/%@ 已达标", met, results.count))
          .font(.deernovaCaption.weight(met == results.count ? .medium : .regular))
          .monospacedDigit()
          .foregroundStyle(met == results.count ? .success : .inkTertiary)
      }

      VStack(alignment: .leading, spacing: 0) {
        ForEach(results) { result in
          let target = result.commentTarget
          Divider()
          VStack(alignment: .leading, spacing: Deernova.space2) {
            HStack(spacing: Deernova.space1) {
              statusTag(result.status, label: target.label)
              Spacer(minLength: Deernova.space2)
              source(result.turn)
              discuss(target)
            }
            Text(result.description)
              .font(.deernovaBody)
              .foregroundStyle(result.status == "achieved" ? .inkSecondary : .ink)
              .fixedSize(horizontal: false, vertical: true)
            if !result.progress.isEmpty || !result.target.isEmpty {
              if result.target.isEmpty {
                Text(result.progress)
                  .font(.deernovaFootnote).monospacedDigit()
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
          }
          .padding(.top, Deernova.space1)
          .padding(.bottom, Deernova.space3)
          .id(target.id)
        }
      }
    }
  }

  private func metricLine(label: String, value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: Deernova.gapInline) {
      Text(label).font(.deernovaCaption).foregroundStyle(.inkTertiary).fixedSize()
      Text(value).font(.deernovaFootnote).monospacedDigit().foregroundStyle(.inkSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func statusTag(_ status: String, label: String) -> some View {
    switch status {
    case "at_risk":
      tag(label, tone: .warning, background: .warningSoft, showsDot: true)
    case "achieved":
      tag(label, tone: .success, background: .successSoft, showsDot: true)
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
      Text(tr("继续草稿")).font(.deernovaCaption).foregroundStyle(.inkSecondary)
        .frame(minHeight: Deernova.hitMin, alignment: .leading).contentShape(.rect)
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder private func discuss(_ target: OKRTarget, topAligned: Bool = false) -> some View {
    if !goal.isArchived {
      let count = commentCounts[target.id] ?? 0
      Button {
        comment(target)
      } label: {
        HStack(spacing: Deernova.space1) {
          Image(systemName: "text.bubble").font(.deernovaFootnote)
          if count > 0 {
            Text("\(count)").font(.deernovaCaption).monospacedDigit()
          }
        }
        .foregroundStyle(count > 0 ? .inkSecondary : .inkTertiary)
        .padding(.top, topAligned ? 2 : 0)
        .frame(
          minWidth: Deernova.hitMin,
          minHeight: Deernova.hitMin,
          alignment: topAligned ? .topTrailing : .trailing
        )
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(tr("评论 %@", target.text))
    }
  }

  @ViewBuilder private func source(
    _ number: Int, tint: Color = .inkTertiary, compact: Bool = false
  ) -> some View {
    if let turn = turns.first(where: { $0.turn == number }) {
      NavigationLink(value: Screen.goal(goal.id, project: goal.project, turnId: turn.id)) {
        Text("#\(number)").font(.deernovaCaption.monospacedDigit()).foregroundStyle(tint)
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin, alignment: .trailing)
          .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .padding(.vertical, compact ? -10 : 0)
      .accessibilityLabel(tr("第 %@ 轮", number))
    }
  }
}
