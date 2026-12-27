import SwiftUI

struct GoalBoard: View {
  let data: Snapshot
  let project: Project?
  let create: () -> Void
  @Binding var projectAction: ProjectAction?
  private var overview: Bool { project == nil }
  var body: some View {
    let projects = Dictionary(
      uniqueKeysWithValues: data.projects.map { ($0.id, data.projectName($0)) })
    let activeGoals = data.goals.filter(\.isActive)
    let restingGoals = data.goals.filter(\.isResting)
    let archivedGoals = data.goals.filter(\.isArchived)
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        if data.goals.isEmpty {
          empty
        } else {
          if !activeGoals.isEmpty {
            sectionHeader(tr("活跃"), count: activeGoals.count)
            goalList(activeGoals, projects: projects)
          }
          if !restingGoals.isEmpty {
            sectionHeader(tr("已暂停"), count: restingGoals.count)
              .padding(.top, activeGoals.isEmpty ? 0 : Deernova.space3)
            goalList(restingGoals, projects: projects)
          }
          if activeGoals.isEmpty && restingGoals.isEmpty {
            VStack(spacing: Deernova.space3) {
              Text(tr("暂无活跃目标"))
                .font(.subheadline).foregroundStyle(.inkTertiary)
              Button {
                create()
              } label: {
                Label(tr("新建目标"), systemImage: "plus")
                  .font(.footnote.weight(.medium))
                  .foregroundStyle(.inkSecondary)
                  .padding(.horizontal, Deernova.space3)
                  .frame(minHeight: 34)
                  .background(.fillHover, in: Capsule())
              }
              .buttonStyle(.plain)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, Deernova.space10)
          }
          if !archivedGoals.isEmpty {
            Divider().padding(.top, Deernova.space3)
            NavigationLink(value: Screen.archived(project: project?.id)) {
              HStack(spacing: Deernova.space2) {
                Image(systemName: "clock.arrow.circlepath")
                  .font(.footnote).foregroundStyle(.inkTertiary)
                Text(tr("已归档")).font(.subheadline).foregroundStyle(.inkSecondary)
                Spacer(minLength: 0)
                Text(archivedGoals.count.formatted())
                  .font(.footnote.monospacedDigit()).foregroundStyle(.inkTertiary)
                Image(systemName: "chevron.right")
                  .font(.caption2.weight(.semibold)).foregroundStyle(.inkTertiary)
              }
              .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
              .contentShape(.rect)
            }
            .buttonStyle(.plain)
          }
        }
      }.padding(.horizontal, Deernova.pageMargin).padding(.bottom, Deernova.space6)
    }.background(.surface)
  }

  private func sectionHeader(_ title: String, count: Int) -> some View {
    HStack(spacing: 6) {
      Text(title)
      Text(count.formatted()).monospacedDigit()
    }
    .font(.caption.weight(.medium))
    .foregroundStyle(.inkTertiary)
    .padding(.top, Deernova.space3)
    .padding(.bottom, Deernova.space1)
  }

  @ViewBuilder private func goalList(_ items: [Goal], projects: [String: String]) -> some View {
    Divider()
    ForEach(items) { goal in
      NavigationLink(value: Screen.goal(goal.id, project: goal.project)) {
        GoalRow(goal: goal, projectName: overview ? projects[goal.project] : nil)
      }.buttonStyle(.plain)
      if goal.id != items.last?.id { Divider() }
    }
  }

  private var empty: some View {
    let noProjects = data.projects.isEmpty
    return VStack(spacing: Deernova.space4) {
      Text(noProjects ? tr("暂无项目") : tr("暂无目标")).font(.deernovaTitle)
      Button {
        if noProjects { projectAction = .open } else { create() }
      } label: {
        Label(
          noProjects ? tr("打开项目") : tr("新建目标"),
          systemImage: noProjects ? "folder" : "plus"
        )
        .font(.subheadline.weight(.medium)).padding(.horizontal, Deernova.space4)
        .frame(minHeight: Deernova.buttonHeightMd).foregroundStyle(.onAccent)
        .background(.ink, in: Capsule()).frame(minHeight: Deernova.hitMin)
      }.buttonStyle(.plain)
      if noProjects {
        Button(tr("新建项目")) { projectAction = .create }.buttonStyle(.borderless)
      }
    }.frame(maxWidth: .infinity).padding(.vertical, Deernova.space12)
  }
}

struct ArchivedGoalsPage: View {
  let data: Snapshot
  let showProject: Bool
  var body: some View {
    let projects = Dictionary(
      uniqueKeysWithValues: data.projects.map { ($0.id, data.projectName($0)) })
    let items = data.goals.filter(\.isArchived)
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        if items.isEmpty {
          Text(tr("暂无已归档目标"))
            .font(.subheadline).foregroundStyle(.inkTertiary)
            .padding(.vertical, Deernova.space6)
        } else {
          ForEach(items) { goal in
            NavigationLink(value: Screen.goal(goal.id, project: goal.project)) {
              GoalRow(goal: goal, projectName: showProject ? projects[goal.project] : nil)
            }.buttonStyle(.plain)
            if goal.id != items.last?.id { Divider() }
          }
        }
      }
      .padding(.horizontal, Deernova.pageMargin)
      .padding(.bottom, Deernova.space6)
    }
    .background(.surface)
  }
}

struct GoalStateMark: View {
  let goal: Goal
  var body: some View {
    Group {
      switch goal.stateKind {
      case .running:
        ProgressView().controlSize(.mini).tint(.brand)
      case .waiting:
        Image(systemName: "pause.circle").font(.footnote).foregroundStyle(.warning)
      case .failed:
        Image(systemName: "xmark.circle.fill").font(.footnote).foregroundStyle(.danger)
      case .active:
        Circle().fill(.success).frame(width: 8, height: 8)
      case .resting:
        Image(systemName: "pause").font(.caption).foregroundStyle(.inkTertiary)
      case .archived:
        Image(systemName: "clock.arrow.circlepath").font(.caption).foregroundStyle(.inkTertiary)
      }
    }
    .frame(width: 18, height: 18)
    .accessibilityHidden(true)
  }
}

private struct GoalRow: View {
  let goal: Goal
  let projectName: String?
  var body: some View {
    let muted = goal.isArchived || goal.isResting
    let created = Date(timeIntervalSince1970: goal.created)
    let locale = Preferences.shared.locale
    let time =
      Calendar.current.isDateInToday(created)
      ? created.formatted(.dateTime.hour().minute().locale(locale))
      : created.formatted(.dateTime.month().day().locale(locale))
    let meta: [String] = {
      var parts = [goal.label]
      if let projectName { parts.append(projectName) }
      if let model = goal.modelName { parts.append(model) }
      if goal.isActive && goal.minutes > 0 { parts.append(tr("每 %@ 分钟", goal.minutes)) }
      return parts
    }()
    HStack(alignment: .top, spacing: Deernova.space2) {
      GoalStateMark(goal: goal).padding(.top, 2)
      VStack(alignment: .leading, spacing: 3) {
        HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
          Text(goal.title)
            .font(.subheadline.weight(muted ? .regular : .medium))
            .foregroundStyle(muted ? .inkSecondary : .ink)
            .lineLimit(1)
          Spacer(minLength: 0)
          Text(time).font(.caption).monospacedDigit().foregroundStyle(.inkTertiary).fixedSize()
        }
        HStack(spacing: 5) {
          Mark(agentLogoName(goal.agent), size: 12).foregroundStyle(.inkTertiary)
          Text(meta.joined(separator: " / "))
            .font(.caption).foregroundStyle(.inkTertiary).lineLimit(1).truncationMode(.tail)
          if goal.stateKind == .waiting || goal.stateKind == .failed {
            Text(goal.stateLabel).font(.caption.weight(.medium)).foregroundStyle(goal.stateTone)
              .fixedSize()
          }
        }
      }
    }
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
    .contentShape(.rect)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      [goal.title, projectName, goal.label, goal.stateLabel, tr("%@ 创建", time)]
        .compactMap { $0 }.joined(separator: ", "))
  }
}

extension View {
  func managementList() -> some View {
    listStyle(.plain).scrollContentBackground(.hidden).background(.surface)
      .environment(\.defaultMinListHeaderHeight, Deernova.hitMin)
      .listSectionSpacing(.custom(Deernova.space2)).textCase(nil)
      .environment(\.defaultMinListRowHeight, Deernova.rowHeight)
      .scrollDismissesKeyboard(.interactively)
  }
}
