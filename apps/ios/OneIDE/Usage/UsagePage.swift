import SwiftUI

private enum Metric: String, CaseIterable {
  case count = "目标数"
  case turns = "轮次"
  case elapsed = "运行时长"
  case tokens = "Token"
}

private struct GoalUsage: Decodable, Identifiable {
  let id, project, title, agent: String
  let turns, elapsedMs, timed, tokens, reported: Int
  let running: Bool?
}

private struct Total {
  let rows: [GoalUsage]
  func number(_ metric: Metric) -> Int {
    switch metric {
    case .count: return rows.count
    case .turns: return rows.reduce(0) { $0 + $1.turns }
    case .elapsed: return rows.reduce(0) { $0 + $1.elapsedMs }
    case .tokens: return rows.reduce(0) { $0 + $1.tokens }
    }
  }
  @MainActor func label(_ metric: Metric) -> String {
    let value = number(metric)
    if metric == .count { return value.formatted(.number.locale(Preferences.shared.locale)) }
    let known = rows.reduce(0) {
      $0 + (metric == .elapsed ? $1.timed : metric == .tokens ? $1.reported : $1.turns)
    }
    let partial = known < number(.turns)
    if partial && (known == 0 || (metric == .elapsed && value < 1000)) { return "—" }
    let prefix = partial ? "≥ " : ""
    guard metric == .elapsed else {
      return prefix + value.formatted(.number.locale(Preferences.shared.locale))
    }
    return prefix + formatElapsed(value, compact: true)
  }
}

struct UsagePage: View {
  let board: Board
  @State private var rows: [GoalUsage]?
  @State private var issue: String?
  @State private var metric: Metric = .count
  @State private var loading = false
  @Environment(\.scenePhase) private var phase
  @Environment(\.dynamicTypeSize) private var type
  @Environment(\.accessibilityReduceMotion) private var reduce
  var body: some View {
    List {
      if let issue { RetryRow(message: issue) { await reload() } }
      if let rows {
        let all = Total(rows: rows)
        let groups = Dictionary(grouping: rows, by: \.project)
        let maximum = groups.values.map { Total(rows: $0).number(metric) }.max() ?? 0
        Section {
          LazyVGrid(
            columns: Array(
              repeating: GridItem(.flexible()), count: type.isAccessibilitySize ? 1 : 2),
            spacing: Deernova.space2
          ) {
            ForEach(Metric.allCases, id: \.self) { item in
              Button {
                metric = item
              } label: {
                VStack(alignment: .leading, spacing: Deernova.space1) {
                  Text(tr(item.rawValue)).font(.subheadline).foregroundStyle(.inkSecondary)
                  Text(all.label(item)).font(.title3.weight(.semibold)).monospacedDigit()
                    .minimumScaleFactor(0.75)
                }.padding(Deernova.space3).frame(maxWidth: .infinity, alignment: .leading)
                  .background(
                    metric == item ? Color.accentSoft : .clear,
                    in: RoundedRectangle(cornerRadius: Deernova.radiusMd)
                  )
                  .contentShape(Rectangle())
              }.buttonStyle(.plain).accessibilityAddTraits(metric == item ? .isSelected : [])
            }
          }.listRowInsets(
            EdgeInsets(
              top: Deernova.space2, leading: Deernova.space2, bottom: Deernova.space2,
              trailing: Deernova.space2))
        }
        Section {
          if board.snapshot?.projects.isEmpty == true {
            Text(tr("暂无项目")).foregroundStyle(.inkSecondary)
          }
          ForEach(board.snapshot?.projects ?? []) { project in
            let total = Total(rows: groups[project.id] ?? [])
            DisclosureGroup {
              if total.rows.isEmpty { Text(tr("暂无目标")).foregroundStyle(.inkSecondary) }
              ForEach(total.rows) { goal in
                let item = Total(rows: [goal])
                VStack(alignment: .leading, spacing: Deernova.space1) {
                  HStack {
                    Text(goal.title)
                    if goal.running == true {
                      Text(tr("执行中")).font(.footnote).foregroundStyle(.brand)
                    }
                  }
                  let agent = agentDisplayName(goal.agent)
                  HStack(spacing: Deernova.space3) {
                    Mark(agentLogoName(goal.agent), size: Deernova.iconSizeSm)
                      .accessibilityHidden(false)
                      .accessibilityLabel(agent)
                    Text(tr("%@ 轮", item.label(.turns)))
                    Text(item.label(.elapsed))
                    Text("\(item.label(.tokens)) Token")
                  }.font(.footnote).foregroundStyle(.inkSecondary)
                }.padding(.vertical, Deernova.space1)
              }
            } label: {
              VStack(spacing: Deernova.space2) {
                HStack {
                  Text(project.name).lineLimit(1).truncationMode(.middle)
                  Spacer()
                  Text(total.label(metric)).monospacedDigit().layoutPriority(1)
                }
                GeometryReader { geo in
                  Capsule().fill(.line).overlay(alignment: .leading) {
                    Capsule().fill(.ink).frame(
                      width: geo.size.width * CGFloat(total.number(metric))
                        / CGFloat(max(1, maximum)))
                  }
                }.frame(height: Deernova.space1).accessibilityHidden(true)
              }.padding(.vertical, Deernova.space2).animation(
                reduce ? nil : .easeOut(duration: Deernova.durationBase), value: metric)
            }
          }
        } header: {
          Text(tr("各项目%@", tr(metric.rawValue)))
        } footer: {
          if rows.contains(where: { $0.reported < $0.turns || $0.timed < $0.turns }) {
            Text(tr("「—」表示暂无数据，「≥」表示仅统计已上报的部分。"))
          }
        }
      } else if issue == nil {
        LoadingRows()
      }
    }.workspaceList().navigationTitle(tr("统计分析"))
      .navigationBarTitleDisplayMode(.inline)
      .refreshable {
        await board.refresh()
        await reload()
      }
      .task(id: phase) {
        while phase == .active && !Task.isCancelled {
          await reload()
          try? await Task.sleep(for: .seconds(5))
        }
      }
  }
  private func reload() async {
    guard !loading else { return }
    loading = true
    defer { loading = false }
    do {
      let data: [GoalUsage] = try await board.api.read("/usage")
      try Task.checkCancellation()
      rows = data
      issue = nil
    } catch { if !Task.isCancelled { issue = error.localizedDescription } }
  }
}
