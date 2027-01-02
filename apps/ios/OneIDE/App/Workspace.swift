import SwiftUI

enum Screen: Hashable {
  case overview, settings
  case project(String)
  case archived(project: String?)
  case goal(String, project: String, turnId: String? = nil, showTools: Bool = false)
  case structure(String, goalId: String? = nil)
  case usage
}

struct Workspace: View {
  @Environment(\.scenePhase) private var phase
  @State private var board: Board
  @State private var path: [Screen] = [.overview]
  @State private var adding: Project?
  @State private var choosing = false
  @State private var projectForm: ProjectAction?
  let disconnected: () -> Void
  init(computer: Computer, disconnected: @escaping () -> Void) {
    _board = State(initialValue: Board(computer))
    self.disconnected = disconnected
  }
  var body: some View {
    @Bindable var state = board
    NavigationStack(path: $path) {
      Group {
        if let data = board.home {
          List {
            Section {
              NavigationLink(value: Screen.overview) {
                Label(tr("全部目标"), systemImage: "list.bullet")
              }.workRow()
            }
            if !data.projects.isEmpty {
              Section(tr("项目")) { ProjectRows(data: data) }
            }
          }.managementList().workspaceRefresh(board)
        } else {
          WorkspaceStatus(board: board)
        }
      }
      .navigationTitle(tr("项目列表"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) { settingsButton }
        if board.home != nil {
          ToolbarItem(placement: .topBarTrailing) {
            Menu {
              ProjectActions(action: $projectForm)
            } label: {
              Image(systemName: "plus")
            }
            .accessibilityLabel(tr("添加项目"))
          }
        }
      }
      .navigationDestination(for: Screen.self) { screen in
        switch screen {
        case .settings: PhoneSettings(board: board, disconnected: disconnected)
        case .usage: UsagePage(board: board)
        case .overview:
          Group {
            if let data = board.home {
              GoalBoard(
                data: data, project: nil, create: { newGoal(data) }, projectAction: $projectForm
              )
              .workspaceRefresh(board)
            } else {
              WorkspaceStatus(board: board)
            }
          }
          .navigationTitle(tr("全部目标")).navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
              settingsButton
              if let data = board.home, !data.goals.isEmpty {
                Button {
                  newGoal(data)
                } label: {
                  Image(systemName: "plus")
                }.accessibilityLabel(tr("新建目标"))
              }
            }
          }
        case .project(let id):
          if let data = board.snapshot, data.project == id,
            let project = data.projects.first(where: { $0.id == id })
          {
            GoalBoard(
              data: data, project: project, create: { adding = project },
              projectAction: $projectForm
            )
            .navigationTitle(project.name).navigationBarTitleDisplayMode(.inline)
            .toolbar {
              ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                  Button {
                    path.append(.structure(id, goalId: nil))
                  } label: {
                    Label(tr("产物与目录"), systemImage: "folder")
                  }
                  Button {
                    path.append(.settings)
                  } label: {
                    Label(tr("设置"), systemImage: "gearshape")
                  }
                } label: {
                  Image(systemName: "ellipsis")
                }.accessibilityLabel(tr("项目操作"))
                if !data.goals.isEmpty {
                  Button {
                    adding = project
                  } label: {
                    Image(systemName: "plus")
                  }.accessibilityLabel(tr("新建目标"))
                }
              }
            }.workspaceRefresh(board)
          } else {
            WorkspaceStatus(board: board)
          }
        case .archived(let projectId):
          if let projectId {
            if let data = board.snapshot, data.project == projectId {
              ArchivedGoalsPage(data: data, showProject: false)
                .navigationTitle(tr("已归档")).navigationBarTitleDisplayMode(.inline)
                .workspaceRefresh(board)
            } else {
              WorkspaceStatus(board: board)
            }
          } else if let data = board.home {
            ArchivedGoalsPage(data: data, showProject: true)
              .navigationTitle(tr("已归档")).navigationBarTitleDisplayMode(.inline)
              .workspaceRefresh(board)
          } else {
            WorkspaceStatus(board: board)
          }
        case .structure(let id, let goalId):
          if let data = board.snapshot, let project = data.projects.first(where: { $0.id == id }) {
            ProjectStructure(
              board: board, project: project, goalId: goalId,
              allowed: data.mobile?.commands == true
            )
            .navigationTitle(tr("产物与目录")).navigationBarTitleDisplayMode(.inline)
          } else {
            WorkspaceStatus(board: board)
          }
        case .goal(let id, let project, let turnId, let showTools):
          if let data = board.snapshot, data.project == project,
            let goal = data.goals.first(where: { $0.id == id })
          {
            GoalPage(
              board: board, goal: goal, data: data, thread: turnId, initialTools: showTools,
              openTurn: { path.append(.goal(id, project: project, turnId: $0, showTools: $1)) },
              onDeleted: { popDeletedGoal(id) }
            )
            .workspaceRefresh(board)
          } else {
            WorkspaceStatus(board: board)
          }
        }
      }
      .sheet(item: $projectForm) { action in
        ProjectForm(board: board, action: action) { id in
          projectForm = nil
          path = [.project(id)]
          Task { await board.refreshHome() }
        }
      }
      .confirmationDialog(tr("选择项目"), isPresented: $choosing, titleVisibility: .visible) {
        if let data = board.home {
          ForEach(data.projects) { project in
            Button(data.projectName(project)) { adding = project }
          }
        }
      }
      .sheet(item: $adding) { project in
        if let data = board.snapshot ?? board.home {
          GoalForm(board: board, project: project, agents: data.agents) { id in
            adding = nil
            path.append(.goal(id, project: project.id))
          }
        }
      }
    }
    .alert(
      "One IDE",
      isPresented: Binding(get: { state.notice != nil }, set: { if !$0 { state.notice = nil } })
    ) {
      Button(tr("关闭")) { state.notice = nil }
    } message: {
      Text(state.notice ?? "")
    }
    .onChange(of: path) { _, new in
      switch new.last(where: { $0 != .settings && $0 != .usage }) {
      case .goal(_, let id, _, _), .project(let id), .structure(let id, _),
        .archived(.some(let id)):
        board.project = id
      default: board.project = ""
      }
    }
    .onChange(of: board.snapshot) { _, snapshot in
      // Pop deleted goal screens cleanly instead of leaving the user trapped on a loading spinner.
      guard let snapshot, !snapshot.project.isEmpty else { return }
      let goalIds = Set(snapshot.goals.map(\.id))
      path.removeAll { screen in
        if case .goal(let id, let project, _, _) = screen, project == snapshot.project {
          return !goalIds.contains(id)
        }
        return false
      }
    }
    .task(id: phase == .active ? board.project : nil) {
      guard phase == .active else { return }
      while !Task.isCancelled {
        await board.refresh()
        do { try await Task.sleep(for: .seconds(4)) } catch { return }
      }
    }
  }
  private func popDeletedGoal(_ id: String) {
    path.removeAll { screen in
      if case .goal(let goalId, _, _, _) = screen { return goalId == id }
      return false
    }
  }
  private var settingsButton: some View {
    Button {
      path.append(.settings)
    } label: {
      Image(systemName: "gearshape")
    }
    .accessibilityLabel(tr("设置"))
  }
  private func newGoal(_ data: Snapshot) {
    if data.projects.count == 1 { adding = data.projects.first } else { choosing = true }
  }
}

private struct WorkspaceStatus: View {
  let board: Board

  var body: some View {
    Group {
      if let message = board.issue {
        ContentUnavailableView {
          VStack(spacing: Deernova.space4) {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: Deernova.emptyIconSize))
              .foregroundStyle(.inkTertiary).accessibilityHidden(true)
            Text(board.reconnecting ? tr("正在重连电脑") : tr("加载失败"))
              .font(.deernovaTitle).foregroundStyle(.ink)
          }
        } description: {
          Text(message).font(.subheadline).foregroundStyle(.inkSecondary)
            .fixedSize(horizontal: false, vertical: true)
        } actions: {
          Button {
            Task { await board.retry() }
          } label: {
            Text(board.retrying ? tr("正在重试…") : tr("立即重试"))
              .font(.callout.weight(.semibold))
              .padding(.horizontal, Deernova.space4)
              .frame(minHeight: Deernova.buttonHeightLg)
              .containerRelativeFrame(.horizontal) { width, _ in min(width * 0.8, 320) }
              .foregroundStyle(.onAccent).background(.ink, in: Capsule())
          }
          .buttonStyle(.plain).disabled(board.retrying)
        }
        .frame(maxWidth: Deernova.contentMax)
      } else {
        ProgressView(board.project.isEmpty ? tr("正在连接…") : tr("正在读取目标…"))
          .foregroundStyle(.inkSecondary)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(.canvas)
  }
}

extension View {
  fileprivate func workspaceRefresh(_ board: Board) -> some View {
    refreshable { await board.retry() }
      .safeAreaInset(edge: .top, spacing: 0) {
        if let message = board.issue {
          HStack(spacing: Deernova.space2) {
            Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
            Text(board.reconnecting ? tr("连接中断，正在重连…") : message)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button {
              Task { await board.retry() }
            } label: {
              Text(board.retrying ? tr("正在重试…") : tr("重试"))
                .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin)
                .contentShape(.rect)
            }.disabled(board.retrying)
          }
          .font(.footnote).foregroundStyle(.inkSecondary)
          .padding(.horizontal, Deernova.pageMargin)
          .frame(maxWidth: .infinity).background(.surface)
        }
      }
  }
}

private struct PhoneSettings: View {
  let board: Board
  let disconnected: () -> Void
  @State private var removing = false
  var body: some View {
    Form {
      Section {
        AppearancePicker()
        LanguagePicker()
      }
      Section {
        NavigationLink(value: Screen.usage) { Label(tr("统计分析"), systemImage: "square.split.3x1") }
      }
      Section(tr("电脑连接")) {
        LabeledContent(tr("地址"), value: board.api.computer.address)
        if let message = board.issue {
          Text(message).font(.footnote).foregroundStyle(.inkSecondary)
        } else {
          LabeledContent(tr("连接状态"), value: board.home == nil ? tr("正在连接…") : tr("已连接"))
        }
        Button(board.retrying ? tr("正在重试…") : board.issue == nil ? tr("刷新") : tr("重试连接")) {
          Task { await board.retry() }
        }.disabled(board.retrying)
        Button(tr("移除此电脑"), role: .destructive) { removing = true }
          .confirmationDialog(
            tr("仅从此 iPhone 中删除连接。请在电脑设置中撤销访问。"), isPresented: $removing, titleVisibility: .visible
          ) {
            Button(tr("移除此电脑"), role: .destructive) {
              do {
                try Computer.forget()
                disconnected()
              } catch { board.notice = error.localizedDescription }
            }
          }
      }
      if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString")
        as? String
      {
        LabeledContent(tr("应用版本"), value: version)
      }
    }.navigationTitle(tr("设置")).navigationBarTitleDisplayMode(.inline)
      .scrollContentBackground(.hidden).background(.canvas)
  }
}
