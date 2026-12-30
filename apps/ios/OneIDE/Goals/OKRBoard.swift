import SwiftUI

struct OKRBoard: View {
  let goal: Goal
  let turns: [ExecutionTurn]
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

  var body: some View {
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
    if let summary = goal.okr?.summary {
      let needsReview = goal.okr?.summaryNeedsReview == true
      HStack {
        Text(needsReview ? tr("上次摘要") : tr("当前现状")).font(.headline)
        Spacer()
        if needsReview {
          Text(tr("关键结果有更新")).font(.caption).foregroundStyle(.inkSecondary)
        }
        source(summary.turn)
      }
      Grid(
        alignment: .leadingFirstTextBaseline, horizontalSpacing: Deernova.space2, verticalSpacing: 0
      ) {
        conclusion(summary, "progress", summary.progress)
        conclusion(summary, "decision", summary.decision)
        conclusion(summary, "nextFocus", summary.nextFocus)
      }
    } else if let (number, text) = lastSummary {
      HStack {
        Text(tr("最近一次总结")).font(.headline)
        Spacer()
        source(number)
      }
      Text(text).padding(.bottom, Deernova.space2)
    }
    if !results.isEmpty {
      HStack(spacing: Deernova.space2) {
        Text(tr("关键结果")).font(.headline).foregroundStyle(.ink)
        Spacer(minLength: 0)
        Text(tr("%@ 项有风险", results.filter { $0.status == "at_risk" }.count))
        Text(tr("%@ 项已达标", results.filter { $0.status == "achieved" }.count))
      }
      .font(.caption).monospacedDigit().foregroundStyle(.inkSecondary)
      .padding(.vertical, Deernova.space3)
      ForEach(results) { result in
        let target = result.commentTarget
        Divider()
        HStack(spacing: 0) {
          VStack(alignment: .leading, spacing: Deernova.space1) {
            Text(result.description).fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
              Text(target.label).fontWeight(result.status == "at_risk" ? .semibold : .regular)
                .foregroundStyle(result.status == "at_risk" ? Color.ink : Color.inkSecondary)
              Text(result.measurement).monospacedDigit().foregroundStyle(.inkSecondary)
            }.font(.subheadline).fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: Deernova.space1)
          source(result.turn)
          discuss(target)
        }.padding(.vertical, Deernova.space2).id(target.id)
      }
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

  private func conclusion(_ summary: GoalOKR.Summary, _ key: String, _ text: String) -> some View {
    let target = OKRTarget(kind: "summary", key: key, version: summary.version, text: text)
    return GridRow {
      Text(target.label).font(.footnote).foregroundStyle(.inkSecondary)
        .fixedSize()
      if text.isEmpty {
        HStack(spacing: Deernova.space2) {
          Text("—")
          if !goal.isArchived && hasDraft(target) {
            Button { comment(target) } label: {
              Text(tr("继续草稿")).font(.caption).foregroundStyle(.inkSecondary)
                .frame(minHeight: Deernova.hitMin).contentShape(.rect)
            }.buttonStyle(.plain)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
        Color.clear.frame(width: Deernova.hitMin, height: Deernova.hitMin)
          .accessibilityHidden(true)
      } else {
        Text(text).fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        discuss(target)
      }
    }.frame(minHeight: Deernova.hitMin).id(target.id)
  }

  @ViewBuilder private func discuss(_ target: OKRTarget) -> some View {
    if !goal.isArchived {
      Button {
        comment(target)
      } label: {
        Image(systemName: "text.bubble").font(.subheadline).foregroundStyle(.inkSecondary)
          .frame(width: Deernova.hitMin, height: Deernova.hitMin).contentShape(.rect)
      }.buttonStyle(.plain).accessibilityLabel(tr("评论 %@", target.text))
    }
  }

  @ViewBuilder private func source(_ number: Int) -> some View {
    if let turn = turns.first(where: { $0.turn == number }) {
      NavigationLink(value: Screen.goal(goal.id, project: goal.project, turnId: turn.id)) {
        Text("#\(number)").font(.caption.monospacedDigit()).foregroundStyle(.inkSecondary)
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin).contentShape(.rect)
      }.buttonStyle(.plain).accessibilityLabel(tr("第 %@ 轮", number))
    }
  }
}
