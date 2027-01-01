import SwiftUI

struct OKRResultCounts: View {
  let results: [GoalOKR.Result]

  var body: some View {
    let riskCount = results.filter { $0.status == "at_risk" }.count
    let metCount = results.filter { $0.status == "achieved" }.count
    let risk = Text(tr("%@ 项有风险", riskCount))
    let met = Text(tr("%@ 项已达标", metCount))
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space2) {
        risk
        met
      }
      HStack(spacing: Deernova.space3) {
        Text("\(tr("有风险")) \(riskCount)").accessibilityLabel(risk)
        Text("\(tr("已达标")) \(metCount)").accessibilityLabel(met)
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
  let commentCounts: [String: Int]
  @Binding var expandedKeys: Set<String>
  @Binding var decisionExpanded: Bool?
  let hasDraft: (OKRTarget) -> Bool
  @Binding var readingAnchor: String?
  let reader: ScrollViewProxy
  let openSource: (String, String?) -> Void
  let comment: (OKRTarget) -> Void

  @State private var openingResult: String?
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.verticalSizeClass) private var verticalSize
  private var compactLargeText: Bool { typeSize.isAccessibilitySize && verticalSize == .compact }
  private var results: [GoalOKR.Result] { goal.okr?.keyResults ?? [] }
  private var needsReview: Bool {
    goal.okr?.summary != nil && goal.okr?.summaryNeedsReview == true
  }

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
          if needsReview && !results.isEmpty { keyResultsSection }
          briefingCard(summary, needsReview: needsReview)
        } else if results.isEmpty, let (number, text) = previous {
          previousSummaryCard(turn: number, text: text)
        }
        if !needsReview && !results.isEmpty {
          keyResultsSection
        }
      }
      .padding(.top, Deernova.space2)
      .padding(.bottom, Deernova.space4)
      .backgroundPreferenceValue(ReadingBounds.self) { bounds in
        if let id = readingAnchor, let bounds {
          trackReadingPosition(id, bounds: bounds)
        }
      }
    }
  }

  private func failureBanner(_ failures: GoalOKR.RecentFailures) -> some View {
    HStack(spacing: Deernova.space2) {
      Image(systemName: "exclamationmark.circle").font(.footnote)
      Text(failures.count == 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count))
        .font(.footnote.weight(.medium)).monospacedDigit()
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
        Text(tr("最近一次总结")).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
        Spacer(minLength: 0)
        if !typeSize.isAccessibilitySize {
          source(turn, subject: tr("最近一次总结"), anchor: Self.overviewAnchor, compact: true)
        }
      }
      Text(text).font(.subheadline).foregroundStyle(.ink)
        .fixedSize(horizontal: false, vertical: true)
      if typeSize.isAccessibilitySize {
        source(turn, subject: tr("最近一次总结"), anchor: Self.overviewAnchor)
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
    let progressComments = commentCounts[progressTarget.id] ?? 0
    let nextComments = commentCounts[nextFocusTarget.id] ?? 0
    let decisionComments = commentCounts[decisionTarget.id] ?? 0
    let canCommentAny =
      !goal.isArchived
      && (!summary.progress.isEmpty || !summary.nextFocus.isEmpty || !summary.decision.isEmpty)

    let title = needsReview ? tr("上次摘要") : tr("当前现状")
    let wide = typeSize.isAccessibilitySize
    // Keep the review warning on its own line, even on a short screen.
    let inlineProgress =
      (compactLargeText || (wide && goal.approval != nil))
      && !needsReview && !summary.progress.isEmpty
    let menu =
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
    return VStack(alignment: .leading, spacing: Deernova.space2) {
      VStack(alignment: .leading, spacing: Deernova.space1) {
        if inlineProgress {
          let label = Text(progressTarget.label).font(.caption.weight(.semibold))
          Text("\(label)  \(summary.progress)")
            .font(.subheadline).foregroundStyle(.ink)
            .fixedSize(horizontal: false, vertical: true)
        } else {
          HStack(spacing: Deernova.space2) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
            if needsReview && !wide {
              tag(tr("关键结果有更新"), tone: .inkSecondary, background: .fillSelected, showsDot: false)
            }
            Spacer(minLength: 0)
            if !wide {
              source(summary.turn, subject: title, anchor: Self.summaryAnchor, compact: true)
              if canCommentAny { menu }
            }
          }
        }
        if needsReview && wide {
          Text(tr("关键结果有更新")).font(.caption).foregroundStyle(.inkSecondary)
        }
      }.id(Self.summaryAnchor)
        .background { readingPosition(Self.summaryAnchor) }

      if showProgress && !inlineProgress {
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
      }
      if wide {
        HStack {
          source(summary.turn, subject: title, anchor: Self.summaryAnchor)
          Spacer(minLength: 0)
          if canCommentAny { menu }
        }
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
        .background { rowAnchor(nextFocusTarget.id) }
      }

      if showDecision {
        Divider()
        decisionRow(decisionTarget, count: decisionComments)
        .background { rowAnchor(decisionTarget.id) }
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

  // Keep the observer on the board. Moving the results above a stale summary
  // replaces the row views, even though the reader is following the same key.
  private struct ReadingBounds: PreferenceKey {
    static var defaultValue: Anchor<CGRect>? { nil }
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
      value = nextValue() ?? value
    }
  }

  private static let readingSpan = "okr-reading-span"
  private static let readingEnd = "okr-reading-end"

  @ViewBuilder private func readingPosition(_ id: String) -> some View {
    if readingAnchor == id {
      Color.clear.anchorPreference(key: ReadingBounds.self, value: .bounds) { $0 }
        .id(Self.readingSpan)
        .overlay(alignment: .bottom) {
          Color.clear.frame(height: 1).id(Self.readingEnd)
        }
    }
  }

  private struct Position: Equatable {
    let viewport: CGRect
    let row: CGRect

    var height: CGFloat { min(row.height, viewport.height) }
    var visible: Bool { row.intersection(viewport).height >= height / 2 }
    var firstScreenVisible: Bool {
      let first = CGRect(origin: row.origin, size: CGSize(width: row.width, height: height))
      return first.intersection(viewport).height + 1 >= height
    }

    // scrollTo aligns the same fraction of the content and viewport.
    var fraction: CGFloat {
      let overflow = row.height - viewport.height
      guard overflow > 1 else { return 0 }
      return min(1, max(0, (viewport.minY - row.minY) / overflow))
    }
  }

  private func trackReadingPosition(_ id: String, bounds: Anchor<CGRect>) -> some View {
    GeometryReader { geometry in
      if let viewport = geometry.bounds(of: .scrollView) {
        // Include requests and errors above the board. Only scrolling moves
        // the viewport relative to the full page content.
        let top = geometry.frame(in: .named(Self.overviewAnchor)).minY
        let position = Position(
          viewport: viewport.offsetBy(dx: 0, dy: top), row: geometry[bounds].offsetBy(dx: 0, dy: top))
        Color.clear
          .onChange(of: openingResult) { previous, current in
            // The status anchor is only laid out after the disclosure opens.
            guard previous == id, current == nil, readingAnchor == id else { return }
            if !position.firstScreenVisible { reader.scrollTo(id, anchor: .center) }
          }
          .onChange(of: position) { old, new in
            // The opening animation passes through clipped frames before the anchor settles.
            guard readingAnchor == id, openingResult != id else { return }
            let moved = abs(old.row.minY - new.row.minY) > 1 || abs(old.row.height - new.row.height) > 1
            if !old.visible {
              // A later refresh can bring a scrolled-away row back into view.
              if moved { readingAnchor = nil }
            } else if old.viewport.width != new.viewport.width || moved {
              // After the reader scrolls past the last line, aligning the whole
              // span would pull a screen-sized result back to its beginning.
              if old.viewport.height > 1, old.viewport.size == new.viewport.size,
                old.row.minY < old.viewport.minY - 1, old.row.maxY < old.viewport.maxY - 1,
                abs(old.row.height - new.row.height) <= 1
              {
                let end = (old.row.maxY - old.viewport.minY - 1) / (old.viewport.height - 1)
                reader.scrollTo(Self.readingEnd, anchor: UnitPoint(x: 0.5, y: end))
              } else if old.fraction > 0, new.row.height > new.viewport.height {
                reader.scrollTo(Self.readingSpan, anchor: UnitPoint(x: 0.5, y: old.fraction))
              } else if !new.firstScreenVisible || old.viewport.width != new.viewport.width {
                reader.scrollTo(id, anchor: id == Self.summaryAnchor ? .top : .center)
              }
            } else if !new.visible {
              readingAnchor = nil
            }
          }
      }
    }.allowsHitTesting(false)
  }

  // Center short rows, but never center more than one screen. Summary rows
  // start at the label. Results use the status within their named row so a
  // long description still leaves room for the measurement.
  private func rowAnchor(_ id: String) -> some View {
    GeometryReader { geometry in
      let row = geometry.bounds(of: .named(id)) ?? CGRect(origin: .zero, size: geometry.size)
      let height = min(row.height, geometry.bounds(of: .scrollView)?.height ?? row.height)
      // Keep a short heading with the result. A long one must leave room for the value.
      let showHeading = row.height <= height || -row.minY <= height / 2
      let start = showHeading ? row.minY : min(0, row.maxY - height)
      // Keep the offset outside the identified area so centering a citation uses its full height.
      VStack(spacing: 0) {
        // Citations open at the first screen. Refreshes can follow the reader past it.
        Color.clear.frame(height: height).id(id)
      }
        .frame(height: row.maxY - start, alignment: .top)
        .background { readingPosition(id) }
        .padding(.top, start)
        .allowsHitTesting(false)
    }
  }

  private var keyResultsSection: some View {
    let risk = results.filter { $0.status == "at_risk" }.count
    let met = results.filter { $0.status == "achieved" }.count
    let allMet = met == results.count

    return VStack(alignment: .leading, spacing: Deernova.space2) {
      HStack(spacing: Deernova.space2) {
        Text(tr("关键结果")).font(.footnote.weight(.medium)).foregroundStyle(.inkSecondary)
        Spacer(minLength: 0)
        if !typeSize.isAccessibilitySize {
          if risk > 0 {
            HStack(spacing: 4) {
              Image(systemName: "exclamationmark.triangle").font(.caption2)
              Text(tr("%@ 项有风险", risk))
            }
            .font(.caption.weight(.medium)).monospacedDigit()
            .foregroundStyle(.ink)
          }
          Text(tr("%@/%@ 已达标", met, results.count))
            .font(.caption.weight(allMet ? .medium : .regular)).monospacedDigit()
            .foregroundStyle(.inkSecondary)
        }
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

  @ViewBuilder private func resultTitle(_ result: GoalOKR.Result, repeated: Bool, expanded: Bool)
    -> some View
  {
    let title = Text(result.description)
      .font(.subheadline.weight(result.status == "achieved" ? .regular : .medium))
      .foregroundStyle(result.status == "achieved" ? .inkSecondary : .ink)
      .multilineTextAlignment(.leading)
    let wrapped = title.lineLimit(expanded ? nil : 2).fixedSize(horizontal: false, vertical: true)
    if repeated {
      let key = Text(verbatim: result.key).font(.caption).foregroundStyle(.inkSecondary)
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
          title.fixedSize()
          key.fixedSize()
        }
        VStack(alignment: .leading, spacing: 3) {
          wrapped
          key.multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        }
      }
    } else {
      wrapped
    }
  }

  private func keyResultRow(_ result: GoalOKR.Result) -> some View {
    let target = result.commentTarget
    let repeated = target.needsKey(in: goal.okr)
    let subject = repeated ? tr("关键结果 %@，%@", result.key, result.description) : result.description
    let expanded = expandedKeys.contains(result.key)
    let count = commentCounts[target.id] ?? 0
    let turn = turns.first(where: { $0.turn == result.turn })

    return VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: Deernova.space2) {
        Button {
          toggle(result)
        } label: {
          HStack(alignment: .top, spacing: Deernova.space2) {
            resultGlyph(result.status)
              .frame(width: 18, height: 18)
              .padding(.top, 2)
              .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
              resultTitle(result, repeated: repeated, expanded: expanded)

              if !expanded {
                let layout =
                  typeSize.isAccessibilitySize
                  ? AnyLayout(VStackLayout(alignment: .leading, spacing: Deernova.space1))
                  : AnyLayout(HStackLayout(spacing: Deernova.space2))
                layout {
                  Text(target.label)
                    .font(.caption.weight(result.status == "at_risk" ? .medium : .regular))
                    .foregroundStyle(statusTextColor(result.status))
                    .fixedSize()
                  if !result.progress.isEmpty {
                    Text(result.progress)
                      .font(.caption).monospacedDigit()
                      .foregroundStyle(.inkSecondary)
                      .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                  }
                  if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                  if count > 0 {
                    threadCountBadge(count)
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
            statusTag(result.status, label: target.label).background { rowAnchor(target.id) }
            if !result.progress.isEmpty || !result.target.isEmpty {
              if result.target.isEmpty {
                Text(result.progress)
                  .font(.footnote).monospacedDigit()
                  .foregroundStyle(.inkSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              } else {
                measurementComparison(result)
              }
            }

            if turn != nil || !goal.isArchived {
              let layout =
                typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: Deernova.space1))
                : AnyLayout(HStackLayout(spacing: Deernova.space4))
              layout {
                if let turn {
                  Button {
                    openSource(turn.id, target.id)
                  } label: {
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
                  .accessibilityLabel(tr("%@，来源第 %@ 轮", subject, result.turn))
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
                  .accessibilityLabel(tr("评论 %@", repeated ? result.key + " · " + target.text : target.text))
                  .accessibilityValue(openThreadCount(count))
                }
                if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
              }
              .padding(.vertical, typeSize.isAccessibilitySize ? 0 : -6)
            }
          }
          .padding(.leading, typeSize.isAccessibilitySize ? 0 : 26)
          .padding(.bottom, Deernova.space3)
        }
      }
      .padding(.horizontal, 14)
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
    .coordinateSpace(name: target.id)
  }

  @ViewBuilder private func resultGlyph(_ status: String) -> some View {
    switch status {
    case "achieved":
      Image(systemName: "checkmark.circle")
        .font(.system(size: 16, weight: .regular))
        .foregroundStyle(.inkSecondary)
    case "at_risk":
      Image(systemName: "exclamationmark.triangle")
        .font(.system(size: 15, weight: .regular))
        .foregroundStyle(.ink)
    default:
      ZStack {
        Circle().strokeBorder(.lineControl, lineWidth: 1.5).frame(width: 14, height: 14)
        Circle().fill(.inkSecondary).frame(width: 4, height: 4)
      }
    }
  }

  private func toggle(_ result: GoalOKR.Result) {
    let id = result.commentTarget.id
    let opening = !expandedKeys.contains(result.key)
    readingAnchor = opening ? id : nil
    openingResult = readingAnchor
    withAnimation(reduceMotion ? nil : .easeOut(duration: Deernova.durationBase)) {
      if opening {
        expandedKeys.insert(result.key)
      } else {
        expandedKeys.remove(result.key)
      }
    } completion: {
      if openingResult == id { openingResult = nil }
    }
  }

  @ViewBuilder private func decisionRow(_ target: OKRTarget, count: Int) -> some View {
    let draft = !goal.isArchived && hasDraft(target)
    let isDecisionOpen = decisionExpanded ?? (count > 0 || draft)
    let showCount = count > 0 && !goal.isArchived && !isDecisionOpen
    let compact = showCount && typeSize.isAccessibilitySize
    if target.text.isEmpty {
      let layout =
        typeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        : AnyLayout(HStackLayout(spacing: Deernova.space2))
      layout {
        Text(tr("取舍") + " —").font(.caption).foregroundStyle(.inkTertiary)
        if draft { resumeDraftButton(target) }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    } else {
      VStack(alignment: .leading, spacing: Deernova.space1) {
        Button {
          setDecisionExpanded(!isDecisionOpen)
        } label: {
          let heading = HStack(spacing: 6) {
            Image(systemName: isDecisionOpen ? "chevron.down" : "chevron.right")
              .font(.caption2)
            Text(tr("取舍")).font(.caption)
              .accessibilityLabel(compact ? tr("取舍") + " " + target.text : tr("取舍"))
          }
          Group {
            if compact {
              ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                  heading
                  Spacer(minLength: 0)
                  threadCountBadge(count)
                }
                VStack(alignment: .leading, spacing: 0) {
                  heading
                  threadCountBadge(count)
                }
              }
            } else {
              HStack(spacing: 6) {
                heading
                if !isDecisionOpen {
                  Text(target.text)
                    .font(.caption)
                    .lineLimit(1)
                    .layoutPriority(-1)
                }
                Spacer(minLength: 0)
                if showCount { threadCountBadge(count) }
              }
            }
          }
          .foregroundStyle(.inkTertiary)
          .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(tr(isDecisionOpen ? "已展开" : "已收起"))
        .onAppear {
          // A discussion opening or closing later must not move the results below.
          if decisionExpanded == nil { decisionExpanded = isDecisionOpen }
        }

        if isDecisionOpen {
          Text(target.text)
            .font(.footnote)
            .lineSpacing(3)
            .foregroundStyle(.inkSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
          if !goal.isArchived {
            inlineCommentBadge(count: count, target: target, showLabel: true)
          }
        }
      }
      .contextMenu {
        if !goal.isArchived {
          Button {
            comment(target)
          } label: {
            Label(tr("评论取舍"), systemImage: "text.bubble")
          }
        }
      }
    }
  }

  private func setDecisionExpanded(_ expanded: Bool) {
    readingAnchor = nil
    let apply = { decisionExpanded = expanded }
    if reduceMotion {
      apply()
    } else {
      withAnimation(.easeOut(duration: Deernova.durationBase), apply)
    }
  }

  private func openThreadCount(_ count: Int) -> String {
    guard count > 0 else { return "" }
    return count == 1 ? tr("1 条未解决讨论") : tr("%@ 条未解决讨论", count)
  }

  private func threadCountBadge(_ count: Int) -> some View {
    HStack(spacing: 3) {
      Image(systemName: "text.bubble")
      Text("\(count)").monospacedDigit()
    }
    .font(.caption2)
    .foregroundStyle(.inkSecondary)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(openThreadCount(count))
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
    .accessibilityValue(openThreadCount(count))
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

  private func statusTextColor(_ status: String) -> Color {
    switch status {
    case "at_risk": .ink
    case "achieved": .inkSecondary
    default: .inkSecondary
    }
  }

  private func measurementComparison(_ result: GoalOKR.Result) -> some View {
    let current = metricLine(label: tr("当前"), value: result.progress)
    let target = metricLine(label: tr("目标值"), value: result.target)
    return ViewThatFits(in: .horizontal) {
      if compactLargeText && !result.progress.isEmpty {
        HStack(spacing: Deernova.space5) {
          current
          target
        }
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        if !result.progress.isEmpty { current }
        target
      }
    }
  }

  private func metricLine(label: String, value: String) -> some View {
    let title = Text(label).font(.caption).foregroundStyle(.inkTertiary).fixedSize()
    let measurement = Text(value).font(.footnote).monospacedDigit().foregroundStyle(.inkSecondary)
      .fixedSize(horizontal: false, vertical: true)
    return ViewThatFits(in: .horizontal) {
      if compactLargeText || !typeSize.isAccessibilitySize {
        HStack(alignment: .firstTextBaseline, spacing: Deernova.gapInline) {
          title
          measurement
        }
      }
      if typeSize.isAccessibilitySize {
        VStack(alignment: .leading, spacing: Deernova.space1) {
          title
          measurement
        }
      }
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
    .font(
      typeSize.isAccessibilitySize
        ? .caption.weight(.medium) : .system(size: Deernova.tagFontSize, weight: .medium)
    )
    .foregroundStyle(tone)
    .padding(.horizontal, Deernova.tagPaddingX)
    .frame(minHeight: Deernova.tagHeight)
    .background(
      background, in: .rect(cornerRadius: min(Deernova.tagRadius, Deernova.tagHeight / 2)))
  }

  @ViewBuilder private func source(
    _ number: Int, subject: String? = nil, anchor: String? = nil, tint: Color = .inkTertiary,
    compact: Bool = false
  ) -> some View {
    if let turn = turns.first(where: { $0.turn == number }) {
      Button {
        openSource(turn.id, anchor)
      } label: {
        Text(verbatim: "#\(number)").font(.caption.monospacedDigit()).foregroundStyle(tint)
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin, alignment: .trailing)
          .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .padding(.vertical, compact ? -10 : 0)
      .accessibilityLabel(subject.map { tr("%@，来源第 %@ 轮", $0, number) } ?? tr("第 %@ 轮", number))
    }
  }
}
