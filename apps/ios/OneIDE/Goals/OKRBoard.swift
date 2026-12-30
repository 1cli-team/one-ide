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
  static let overviewAnchor = "okr-overview"
  static let summaryAnchor = "okr-summary-heading"

  let goal: Goal
  let turns: [ExecutionTurn]
  let hasDraft: (OKRTarget) -> Bool
  let readingAnchor: String?
  let restore: (String) -> Void
  let openSource: (String, String?) -> Void
  let comment: (OKRTarget) -> Void

  @Environment(\.dynamicTypeSize) private var typeSize
  private var results: [GoalOKR.Result] { goal.okr?.keyResults ?? [] }
  private var needsReview: Bool {
    goal.okr?.summary != nil && goal.okr?.summaryNeedsReview == true
  }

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
      if needsReview { resultList }
      let fullWidth = typeSize >= .accessibility3 && !summary.progress.isEmpty
      VStack(alignment: .leading, spacing: 0) {
        if fullWidth {
          fullWidthProgress(summary)
        } else {
          let review = Text(tr("关键结果有更新")).font(.caption).foregroundStyle(.inkSecondary)
          HStack {
            let title = needsReview ? tr("上次摘要") : tr("当前现状")
            Text(title).font(.headline)
            Spacer()
            if needsReview && !typeSize.isAccessibilitySize { review }
            source(summary.turn, subject: title, anchor: Self.summaryAnchor)
          }
          if needsReview && typeSize.isAccessibilitySize { review }
        }
      }.id(Self.summaryAnchor)
        .background { readingPosition(Self.summaryAnchor) }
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
        if !typeSize.isAccessibilitySize {
          source(number, subject: tr("最近一次总结"), anchor: Self.overviewAnchor)
        }
      }
      Text(text).padding(.bottom, Deernova.space2)
      if typeSize.isAccessibilitySize {
        source(number, subject: tr("最近一次总结"), anchor: Self.overviewAnchor)
          .frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
    if !needsReview { resultList }
  }

  private struct Position: Equatable {
    let width: CGFloat
    let visible: Bool
  }

  // A width change can move a result into history. Restore it only if the
  // reader was still looking at that item before the change.
  @ViewBuilder private func readingPosition(_ id: String) -> some View {
    if readingAnchor == id {
      GeometryReader { geometry in
        if let viewport = geometry.bounds(of: .scrollView) {
          let row = CGRect(origin: .zero, size: geometry.size)
          let visible = row.intersection(viewport).height >= min(row.height, viewport.height) / 2
          Color.clear.onChange(of: Position(width: viewport.width, visible: visible)) { old, new in
            if old.visible && old.width != new.width { restore(id) }
          }
        }
      }.allowsHitTesting(false)
    }
  }

  // Scroll to the whole row when it fits. For taller rows, keep the status and
  // start of the measurement visible even if the description spans a screen.
  private func resultAnchor(_ id: String) -> some View {
    GeometryReader { geometry in
      let row = geometry.bounds(of: .named(id)) ?? CGRect(origin: .zero, size: geometry.size)
      let height = min(row.height, geometry.bounds(of: .scrollView)?.height ?? row.height)
      // Keep a short heading with the result. A long one must leave room for the value.
      let showHeading = row.height <= height || -row.minY <= height / 2
      let start = showHeading ? row.minY : min(0, row.maxY - height)
      // Keep the offset outside the identified area so centering a citation uses its full height.
      VStack(spacing: 0) {
        Color.clear.frame(height: height).id(id)
      }.padding(.top, start)
        .allowsHitTesting(false)
    }
  }

  @ViewBuilder private var resultList: some View {
    if !results.isEmpty {
      // Move the results as a single section so the lazy history can't reuse stale rows.
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: Deernova.space2) {
          Text(tr("关键结果")).font(.headline).foregroundStyle(.ink)
          Spacer(minLength: 0)
          if !typeSize.isAccessibilitySize { OKRResultCounts(results: results) }
        }.padding(.vertical, Deernova.space3)
        ForEach(Array(results.enumerated()), id: \.element.id) { index, result in
          let repeated = results.contains {
            $0.turn == result.turn && $0.description == result.description && $0.key != result.key
          }
          let subject =
            repeated ? tr("关键结果 %@，%@", index + 1, result.description) : result.description
          let target = result.commentTarget
          Divider()
          let description = Text(result.description).fixedSize(horizontal: false, vertical: true)
          let controls = HStack(spacing: Deernova.space1) {
            source(result.turn, subject: subject, anchor: target.id)
            discuss(target)
          }.fixedSize()
          let status = Text(target.label)
            .fontWeight(result.status == "at_risk" ? .semibold : .regular)
            .foregroundStyle(result.status == "at_risk" ? Color.ink : Color.inkSecondary)
          let measurement = Text("\(status)  \(result.measurement)")
            .font(.subheadline).monospacedDigit().foregroundStyle(.inkSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .background { resultAnchor(target.id) }
          // Allow wrapping beside the controls only at standard text sizes.
          let heading = description.frame(idealWidth: typeSize.isAccessibilitySize ? nil : 0)
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 0) {
              VStack(alignment: .leading, spacing: Deernova.space1) {
                description
                measurement
              }
              Spacer(minLength: Deernova.space1)
              controls
            }
            withSource(heading, actions: controls, spacing: Deernova.space1) {
              measurement
            }
          }.padding(.vertical, Deernova.space2).coordinateSpace(name: target.id)
            .background { readingPosition(target.id) }
        }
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
        (inline ? Text("\(label)  \(text)") : Text(text))
          .gridCellColumns(inline ? 2 : 1)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        discuss(target)
      }
    }.frame(minHeight: Deernova.hitMin).id(target.id)
      .background { readingPosition(target.id) }
  }

  private func fullWidthProgress(_ summary: GoalOKR.Summary) -> some View {
    let target = OKRTarget(
      kind: "summary", key: "progress", version: summary.version, text: summary.progress)
    let subject = needsReview ? tr("上次摘要") : target.label
    let title = Text(subject)
      .font(.footnote.weight(.semibold)).accessibilityAddTraits(.isHeader)
    let actions = HStack(spacing: Deernova.space1) {
      source(summary.turn, subject: subject, anchor: Self.summaryAnchor)
      discuss(target)
    }
    return withSource(title, actions: actions) {
      if needsReview {
        Text(tr("关键结果有更新")).font(.caption).foregroundStyle(.inkSecondary)
      }
      Text(summary.progress)
    }.id(target.id)
      .background { readingPosition(target.id) }
  }

  private func withSource(
    _ title: some View, actions: some View, spacing: CGFloat = 0,
    @ViewBuilder content: () -> some View
  ) -> some View {
    let detail = VStack(alignment: .leading, spacing: 0) { content() }
      .fixedSize(horizontal: false, vertical: true)
    return ViewThatFits(in: .horizontal) {
      VStack(alignment: .leading, spacing: spacing) {
        HStack(spacing: 0) {
          title
          Spacer(minLength: Deernova.space2)
          actions.fixedSize()
        }
        // Only the title and controls determine whether the header fits.
        detail.frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
      }
      VStack(alignment: .leading, spacing: spacing) {
        title
        detail
        actions.frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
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

  @ViewBuilder private func source(_ number: Int, subject: String? = nil, anchor: String? = nil)
    -> some View
  {
    if let turn = turns.first(where: { $0.turn == number }) {
      Button {
        openSource(turn.id, anchor)
      } label: {
        Text(verbatim: "#\(number)").font(.caption.monospacedDigit()).foregroundStyle(.inkSecondary)
          .fixedSize()
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin).contentShape(.rect)
      }.buttonStyle(.plain)
        .accessibilityLabel(subject.map { tr("%@，来源第 %@ 轮", $0, number) } ?? tr("第 %@ 轮", number))
    }
  }
}
