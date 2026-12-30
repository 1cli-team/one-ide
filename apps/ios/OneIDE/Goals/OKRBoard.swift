import SwiftUI

struct OKRResultCounts: View {
  let results: [GoalOKR.Result]

  var body: some View {
    let risk = Text(tr("%@ 项有风险", results.filter { $0.status == "at_risk" }.count))
    let met = Text(tr("%@ 项已达标", results.filter { $0.status == "achieved" }.count))
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space2) {
        risk
        met
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        risk
        met
      }
    }.font(.caption).monospacedDigit().foregroundStyle(.inkSecondary)
  }
}

struct OKRBoard: View {
  let goal: Goal
  let turns: [ExecutionTurn]
  let hasDraft: (OKRTarget) -> Bool
  let comment: (OKRTarget) -> Void

  @Environment(\.dynamicTypeSize) private var typeSize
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
    if let failures = goal.okr?.recentFailures {
      HStack(spacing: Deernova.space2) {
        Text(failures.count == 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count))
          .font(.footnote.weight(.medium)).monospacedDigit().foregroundStyle(.ink)
        source(failures.turn)
      }
    }
    if let summary = goal.okr?.summary {
      let needsReview = goal.okr?.summaryNeedsReview == true
      let fullWidth = typeSize >= .accessibility3 && !needsReview && !summary.progress.isEmpty
      if fullWidth {
        fullWidthProgress(summary)
      } else {
        let review = Text(tr("关键结果有更新")).font(.caption).foregroundStyle(.inkSecondary)
        HStack {
          Text(needsReview ? tr("上次摘要") : tr("当前现状")).font(.headline)
          Spacer()
          if needsReview && !typeSize.isAccessibilitySize { review }
          source(summary.turn)
        }
        if needsReview && typeSize.isAccessibilitySize { review }
      }
      Grid(
        alignment: .leadingFirstTextBaseline, horizontalSpacing: Deernova.space2, verticalSpacing: 0
      ) {
        if !fullWidth { conclusion(summary, "progress", summary.progress) }
        conclusion(summary, "decision", summary.decision)
        conclusion(summary, "nextFocus", summary.nextFocus)
      }
    } else if results.isEmpty, let (number, text) = previous {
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
        if !typeSize.isAccessibilitySize { OKRResultCounts(results: results) }
      }.padding(.vertical, Deernova.space3)
      ForEach(results) { result in
        let target = result.commentTarget
        Divider()
        let controls = HStack(spacing: 0) {
          source(result.turn)
          discuss(target)
        }
        let status = Text(target.label)
          .fontWeight(result.status == "at_risk" ? .semibold : .regular)
          .foregroundStyle(result.status == "at_risk" ? Color.ink : Color.inkSecondary)
        let measurement = Text("\(status)  \(result.measurement)")
          .font(.subheadline).monospacedDigit().foregroundStyle(.inkSecondary)
          .fixedSize(horizontal: false, vertical: true)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: Deernova.space1) {
              Text(result.description)
              measurement
            }
            Spacer(minLength: Deernova.space1)
            controls
          }
          VStack(alignment: .leading, spacing: Deernova.space1) {
            HStack(spacing: 0) {
              Text(result.description).fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: Deernova.space1)
              controls
            }
            measurement
          }
        }.padding(.vertical, Deernova.space2).id(target.id)
      }
    }
  }

  private func conclusion(_ summary: GoalOKR.Summary, _ key: String, _ text: String) -> some View {
    let target = OKRTarget(kind: "summary", key: key, version: summary.version, text: text)
    let label = Text(target.label).font(.footnote).foregroundStyle(.inkSecondary)
    let inline = typeSize.isAccessibilitySize
    return GridRow {
      if !inline { label.fixedSize() }
      if text.isEmpty {
        let layout =
          inline
          ? AnyLayout(VStackLayout(alignment: .leading, spacing: Deernova.space1))
          : AnyLayout(HStackLayout(spacing: Deernova.space2))
        layout {
          inline ? Text("\(label)  —") : Text("—")
          if !goal.isArchived && hasDraft(target) {
            Button {
              comment(target)
            } label: {
              Text(tr("继续草稿")).font(.caption).foregroundStyle(.inkSecondary)
                .frame(minHeight: Deernova.hitMin).contentShape(.rect)
            }.buttonStyle(.plain)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .gridCellColumns(inline ? 3 : 1)
        if !inline {
          Color.clear.frame(width: Deernova.hitMin, height: Deernova.hitMin)
            .accessibilityHidden(true)
        }
      } else {
        let underHeading = key == "progress" && typeSize >= .accessibility3
        (inline && !underHeading ? Text("\(label)  \(text)") : Text(text))
          .gridCellColumns(inline ? 2 : 1)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        discuss(target)
      }
    }.frame(minHeight: Deernova.hitMin).id(target.id)
  }

  private func fullWidthProgress(_ summary: GoalOKR.Summary) -> some View {
    let target = OKRTarget(
      kind: "summary", key: "progress", version: summary.version, text: summary.progress)
    let title = Text(target.label).font(.footnote.weight(.semibold)).accessibilityAddTraits(
      .isHeader)
    let actions = HStack(spacing: Deernova.space1) {
      source(summary.turn)
      discuss(target)
    }
    return VStack(alignment: .leading, spacing: 0) {
      GoalInfoRow(leading: title, trailing: actions)
      Text(summary.progress).fixedSize(horizontal: false, vertical: true)
    }.id(target.id)
  }

  @ViewBuilder private func discuss(_ target: OKRTarget) -> some View {
    if !goal.isArchived {
      Button {
        comment(target)
      } label: {
        Image(systemName: "text.bubble").font(.subheadline).foregroundStyle(.inkSecondary)
          .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
          .frame(width: Deernova.hitMin, height: Deernova.hitMin).contentShape(.rect)
      }.buttonStyle(.plain).accessibilityLabel(tr("评论 %@", target.text))
    }
  }

  @ViewBuilder private func source(_ number: Int) -> some View {
    if let turn = turns.first(where: { $0.turn == number }) {
      NavigationLink(value: Screen.goal(goal.id, project: goal.project, turnId: turn.id)) {
        Text("#\(number)").font(.caption.monospacedDigit()).foregroundStyle(.inkSecondary)
          .fixedSize()
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin).contentShape(.rect)
      }.buttonStyle(.plain).accessibilityLabel(tr("第 %@ 轮", number))
    }
  }
}
