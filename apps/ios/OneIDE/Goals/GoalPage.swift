import Combine
import SwiftUI

extension EnvironmentValues {
  @Entry var goalDay = LocalDay()
}

private enum GoalSection: Hashable { case overview, turns, comments }
private enum TurnSection: Hashable { case body, tools, comments }

// Keep each draft bound to its destination, including while an upload is in flight.
@MainActor private final class CommentDrafts {
  @MainActor @Observable final class Draft {
    var text = ""
    var selection: Range<String.Index>?
    let attachments = AttachmentDrafts()
    var okrTarget: OKRTarget?

    var hasContent: Bool {
      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.items.isEmpty
    }
  }

  private var drafts: [String: Draft] = [:]

  func draft(for key: String) -> Draft {
    if let saved = drafts[key] { return saved }
    let draft = Draft()
    drafts[key] = draft
    return draft
  }

  func draft(for target: OKRTarget) -> Draft {
    let draft = draft(for: target.id)
    // Reopening a draft must respect a removed quote, even if the row was refilled.
    if !target.text.isEmpty && !draft.hasContent {
      draft.okrTarget = target
    }
    return draft
  }

  func hasDraft(for target: OKRTarget) -> Bool {
    drafts[target.id]?.hasContent == true
  }
}

private struct DayGroup: Identifiable {
  let id: String
  // A manual choice belongs to the displayed date, even when local midnight shifts.
  let localDate: DateComponents
  let label: String
  var turns: [ExecutionTurn]

  static func key(for date: Date, in calendar: Calendar) -> String {
    String(Int(calendar.startOfDay(for: date).timeIntervalSince1970))
  }
}

struct GoalPage: View {
  let board: Board
  let goal: Goal
  let data: Snapshot
  let thread: String?
  let openTurn: (String, Bool) -> Void
  var onDeleted: () -> Void = {}

  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @State private var today = LocalDay()
  @State private var clockRevision = 0
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var section: GoalSection = .overview
  @State private var expandedOKRKeys: Set<String> = []
  @Environment(\.verticalSizeClass) private var verticalSize
  @State private var turnSection: TurnSection
  @State private var showCommentTurns = false
  @State private var dayExpansion: [DateComponents: Bool] = [:]
  @State private var readingDays: Set<String> = []
  @State private var decisionExpanded: Bool?
  @State private var infoOverride: Bool?
  @State private var okrDraft: CommentDrafts.Draft?
  @State private var detachedDraft: OKRTarget?
  @State private var scrollTarget: String?
  @State private var sourceAnchor: String?
  @State private var readingAnchor: String?
  @State private var offscreenApprovalID: String?
  @State private var readingApprovalID: String?
  @State private var historyPosition: String?
  @State private var historyOrigin: (turnID: String, dayID: String)?
  @State private var discussionOrigin: (rootID: String, runID: String)?
  @State private var returningToDiscussion = false
  @State private var showResolved = false
  @State private var replying = ""
  @State private var commentDrafts = CommentDrafts()
  @FocusState private var focusedDraft: String?
  @State private var shortViewport = false
  @State private var editing = false
  @State private var archiveConfirm = false
  @State private var deleteConfirm = false

  init(
    board: Board, goal: Goal, data: Snapshot, thread: String?, initialTools: Bool = false,
    openTurn: @escaping (String, Bool) -> Void,
    onDeleted: @escaping () -> Void = {}
  ) {
    self.board = board
    self.goal = goal
    self.data = data
    self.thread = thread
    self.openTurn = openTurn
    self.onDeleted = onDeleted
    _turnSection = State(initialValue: initialTools ? .tools : .body)
  }

  private var project: Project? { data.projects.first { $0.id == data.project } }
  private var ready: Bool { data.agents.first { $0.name == goal.agent }?.ready == true }
  private var allGoalTurns: [ExecutionTurn] { data.turns.filter { $0.goal == goal.id } }
  private struct DiscussionIndex {
    let open: [Entry]
    let closed: [Entry]
    let replies: [String: [Entry]]
    let turnTitles: [String: String]
  }

  private func buildDiscussionIndex(_ turns: [ExecutionTurn]) -> DiscussionIndex {
    var latestActivity: [String: (created: TimeInterval, index: Int)] = [:]
    var replyMap: [String: [Entry]] = [:]
    var roots: [Entry] = []
    for (idx, c) in data.comments.enumerated() where c.goal == goal.id {
      let rootId = c.thread ?? c.id
      if let prev = latestActivity[rootId] {
        if c.created > prev.created || (c.created == prev.created && idx > prev.index) {
          latestActivity[rootId] = (c.created, idx)
        }
      } else {
        latestActivity[rootId] = (c.created, idx)
      }
      if let parent = c.thread {
        replyMap[parent, default: []].append(c)
      } else if thread == nil || c.turnId == thread {
        roots.append(c)
      }
    }
    roots.sort { a, b in
      let la = latestActivity[a.id] ?? (a.created, 0)
      let lb = latestActivity[b.id] ?? (b.created, 0)
      return la.created != lb.created ? la.created > lb.created : la.index > lb.index
    }
    var openList: [Entry] = []
    var closedList: [Entry] = []
    for root in roots {
      if root.resolved == 1 {
        closedList.append(root)
      } else {
        openList.append(root)
      }
    }
    let titles = Dictionary(uniqueKeysWithValues: turns.map { ($0.id, $0.title) })
    return DiscussionIndex(
      open: openList, closed: closedList, replies: replyMap, turnTitles: titles)
  }

  private func activeReplying(in open: [Entry]) -> String {
    guard !replying.isEmpty, open.contains(where: { $0.id == replying }) else { return "" }
    return replying
  }
  private func commentHint(activeReply: String) -> String {
    if !activeReply.isEmpty,
      let last = data.comments.last(where: {
        $0.thread == activeReply || $0.id == activeReply
      })
    {
      return last.replyHint
    }
    if let target = okrDraft?.okrTarget {
      return target.matchesPreviousSummary(in: goal.okr) ? tr("评论上次摘要…") : tr("评论现状…")
    }
    return thread == nil ? tr("添加评论…") : tr("评论本轮…")
  }
  private var recipient: String {
    if goal.busy == true { return tr("本轮结束后发给 %@", goal.label) }
    if !goal.hasSession { return tr("发送并启动 %@", goal.label) }
    return goal.isResting ? tr("发给 %@ 并恢复", goal.label) : tr("发给 %@", goal.label)
  }
  private var showingComments: Bool {
    return thread == nil ? section == .comments : turnSection == .comments
  }
  private var nextReminderTime: String? {
    guard goal.isActive, goal.busy != true, goal.minutes > 0, let next = goal.next, next > 0
    else { return nil }
    return formatTimestamp(Date(timeIntervalSince1970: next), future: true, today: today)
  }

  private var reminderText: String? {
    guard !goal.isArchived, goal.minutes > 0 else { return nil }
    let detail: String
    if goal.isActive && goal.busy == true {
      detail = tr("本轮结束后计时")
    } else if let time = nextReminderTime {
      detail = tr("下次 %@", time)
    } else if goal.isActive && !goal.hasSession {
      detail = tr("执行后开始提醒")
    } else {
      detail = tr("提醒已暂停")
    }
    let sep = Preferences.shared.language == .english ? ", " : "，"
    return tr("每 %@ 分钟", goal.minutes) + sep + detail
  }

  private func groupedByDay(_ turns: [ExecutionTurn]) -> [DayGroup] {
    let calendar = today.calendar
    let sorted = turns.sorted {
      $0.timestamp != $1.timestamp ? $0.timestamp > $1.timestamp : $0.turn > $1.turn
    }
    var order: [String] = []
    var groups: [String: DayGroup] = [:]
    for turn in sorted {
      let date = Date(timeIntervalSince1970: turn.timestamp)
      let key = DayGroup.key(for: date, in: calendar)
      if groups[key] == nil {
        order.append(key)
        groups[key] = DayGroup(
          id: key, localDate: calendar.dateComponents([.era, .year, .month, .day], from: date),
          label: formatDayHeading(date, today: today), turns: [])
      }
      groups[key]?.turns.append(turn)
    }
    return order.compactMap { groups[$0] }
  }

  var body: some View {
    let goalTurns = allGoalTurns
    let index = buildDiscussionIndex(goalTurns)
    let activeReply = activeReplying(in: index.open)
    let currentTurn = thread.flatMap { id in goalTurns.first { $0.id == id } }
    let approval = thread == nil || currentTurn?.status == "in_progress" ? goal.approval : nil
    let request = approval.map {
      GoalApproval(board: board, goalID: goal.id, approval: $0, readerID: $readingApprovalID)
    }
    let visible = showCommentTurns ? goalTurns : goalTurns.filter { $0.source != "comment" }
    VStack(spacing: 0) {
      let hideTabs =
        shortViewport && showingComments && focusedDraft != nil && verticalSize == .compact
        && typeSize.isAccessibilitySize
      if thread == nil && !hideTabs {
        goalHeader(visibleCount: visible.count, openCommentsCount: index.open.count)
      }
      ScrollViewReader { proxy in
        ScrollView {
          // Keep source anchors mounted across size and rank changes.
          VStack(alignment: .leading, spacing: 0) {
            Color.clear.frame(height: 0).id("goal-top")
            // Inserting a request above a lazy list moves the discussion or turn being read.
            if let approval, let request, thread != nil || section == .overview {
              request
                .accessibilityHidden(offscreenApprovalID == approval.id)
                .onGeometryChange(for: Bool.self) { geometry in
                  guard thread == nil, let viewport = geometry.bounds(of: .scrollView) else { return false }
                  return viewport.minY >= geometry.size.height
                } action: { above in
                  offscreenApprovalID = above ? approval.id : nil
                }
                .id(approval.id)
            }
            if thread != nil {
              if let entry = currentTurn {
                LazyVStack(alignment: .leading, spacing: 0) {
                  turnDetail(entry, goalTurns: goalTurns, index: index, waiting: approval != nil)
                }
              } else {
                Text(tr("暂无执行记录"))
                  .font(.subheadline).foregroundStyle(.inkTertiary)
                  .padding(.vertical, Deernova.space6)
              }
            } else {
              goalRoot(goalTurns: goalTurns, visible: visible, index: index, reader: proxy)
            }
          }
          .padding(.horizontal, Deernova.pageMargin)
          .padding(.bottom, Deernova.space6)
          .coordinateSpace(name: OKRBoard.overviewAnchor)
          .id(OKRBoard.overviewAnchor)
        }
        .scrollPosition(id: $historyPosition, anchor: .top)
        .task {
          // The discussion may have moved, and the run may now be attached to a reply.
          if let discussionOrigin {
            guard showingComments else { return }
            if index.closed.contains(where: { $0.id == discussionOrigin.rootID }) {
              showResolved = true
            } else if !index.open.contains(where: { $0.id == discussionOrigin.rootID }) {
              self.discussionOrigin = nil
              return
            }
            // Materialize the lazy row before targeting a button inside it.
            scrollTarget = discussionOrigin.rootID
            return
          }
          // A time zone change can move the open turn into a collapsed day.
          if let historyOrigin {
            self.historyOrigin = nil
            guard section == .turns,
              let turn = visible.first(where: { $0.id == historyOrigin.turnID })
            else { return }
            let current = LocalDay()
            let date = Date(timeIntervalSince1970: turn.timestamp)
            let day = DayGroup.key(for: date, in: current.calendar)
            guard day != historyOrigin.dayID else { return }
            today = current
            historyPosition = nil
            readingDays.insert(day)
            scrollTarget = turn.id
            return
          }
          // A result can change rank or source while its original turn is open.
          guard let sourceAnchor else { return }
          await Task.yield()
          guard !Task.isCancelled else { return }
          self.sourceAnchor = nil
          // A legacy summary disappears when the first results or summary arrive.
          if sourceAnchor == OKRBoard.overviewAnchor {
            if goal.okr?.summary != nil || goal.okr?.keyResults.isEmpty == false {
              proxy.scrollTo(sourceAnchor, anchor: .top)
            }
            return
          }
          // After newer measurements move the summary down, keep its notice and progress together.
          let movedSummary =
            sourceAnchor == OKRBoard.summaryAnchor && goal.okr?.summaryNeedsReview == true
          proxy.scrollTo(sourceAnchor, anchor: movedSummary ? .top : nil)
          readingAnchor = sourceAnchor
        }
        .task(id: scrollTarget) {
          guard let target = scrollTarget else { return }
          await Task.yield()
          guard !Task.isCancelled else { return }
          if let origin = discussionOrigin, origin.rootID == target {
            // Wait for the moved thread to lay out before addressing a button inside it.
            proxy.scrollTo(target, anchor: .top)
            returningToDiscussion = true
          } else {
            proxy.scrollTo(
              target,
              anchor: target == OKRBoard.summaryAnchor || target == "goal-top" ? .top : .center)
          }
          if section == .overview { readingAnchor = target }
          scrollTarget = nil
        }
      }
      .onChange(of: section) { _, section in
        if section != .overview { readingAnchor = nil }
        if section != .turns {
          historyPosition = nil
          readingDays.removeAll()
        }
      }
      .onChange(of: showingComments) { _, visible in
        if !visible {
          showResolved = false
          discussionOrigin = nil
          returningToDiscussion = false
        }
      }
      .scrollDismissesKeyboard(.interactively)
    }
    .background(.surface)
    .environment(\.goalDay, today)
    .onChange(of: !replying.isEmpty && activeReply.isEmpty, initial: true) { _, lostReply in
      guard lostReply else { return }
      // A dismissing sheet must not refocus the general comment after its reply closes.
      replying = ""
      focusedDraft = nil
    }
    .onChange(of: approval?.id) { readingApprovalID = nil }
    .sheet(isPresented: Binding(
      get: { readingApprovalID != nil && readingApprovalID == approval?.id },
      set: { if !$0 && readingApprovalID == approval?.id { readingApprovalID = nil } }
    )) {
      request?.details
    }
    .onReceive(
      NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)
    ) { _ in
      // Reschedule even when the clock moved within the same calendar day.
      clockRevision += 1
    }
    .task(id: scenePhase == .active ? clockRevision : nil) {
      guard scenePhase == .active else { return }
      while !Task.isCancelled {
        let current = LocalDay()
        if today != current { today = current }
        do {
          // Keep the midnight refresh prompt even after a long foreground session.
          let remaining = max(0, current.end.timeIntervalSinceNow)
          try await Task.sleep(for: .seconds(remaining), tolerance: .seconds(1))
        } catch { return }
      }
    }
    .navigationTitle(currentTurn.map { tr("第 %@ 轮", $0.turn) } ?? goal.title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if thread == nil {
        ToolbarItemGroup(placement: .topBarTrailing) {
          if goal.busy == true {
            Button {
              board.action("/goals/pause", ["id": goal.id])
            } label: {
              Image(systemName: "stop").font(.subheadline).foregroundStyle(.danger)
            }
            .accessibilityLabel(goal.minutes > 0 ? tr("停止本轮并暂停提醒") : tr("停止本轮"))
            .disabled(board.working)
          } else if goal.isArchived {
            Button {
              board.action("/goals/unarchive", ["id": goal.id])
            } label: {
              Image(systemName: "arrow.uturn.backward").font(.subheadline).foregroundStyle(.ink)
            }
            .accessibilityLabel(tr("取消归档"))
            .disabled(board.working)
          } else if ready {
            Button {
              board.action("/goals/start", ["id": goal.id])
            } label: {
              Image(systemName: "play").font(.subheadline).foregroundStyle(.ink)
            }
            .accessibilityLabel(
              goal.isActive ? tr("立即运行") : !goal.hasSession ? tr("开始") : tr("恢复")
            )
            .disabled(board.working)
          }
          NavigationLink(value: Screen.structure(goal.project, goalId: goal.id)) {
            Image(systemName: "sidebar.right")
          }
          .accessibilityLabel(tr("产物与目录"))
          Menu {
            if !goal.isArchived {
              Button {
                editing = true
              } label: {
                Label(tr("编辑目标"), systemImage: "pencil")
              }
              if goal.isActive && goal.busy != true {
                Button {
                  board.action("/goals/pause", ["id": goal.id])
                } label: {
                  Label(tr("暂停提醒"), systemImage: "pause")
                }
              }
              if goal.isResting && ready {
                Button {
                  board.action("/goals/start", ["id": goal.id])
                } label: {
                  Label(tr("恢复"), systemImage: "play")
                }
              }
              Divider()
              Button {
                archiveConfirm = true
              } label: {
                Label(tr("归档"), systemImage: "clock.arrow.circlepath")
              }
            } else {
              Button {
                board.action("/goals/unarchive", ["id": goal.id])
              } label: {
                Label(tr("取消归档"), systemImage: "arrow.uturn.backward")
              }
            }
            Divider()
            Button(role: .destructive) {
              deleteConfirm = true
            } label: {
              Label(tr("删除目标"), systemImage: "trash")
            }
          } label: {
            Image(systemName: "ellipsis")
          }
          .accessibilityLabel(tr("目标操作"))
          .disabled(board.working)
        }
      }
    }
    .sheet(isPresented: $editing) {
      if let project {
        GoalForm(board: board, project: project, agents: data.agents, goal: goal) { _ in
          editing = false
        }
      }
    }
    .confirmationDialog(
      tr("归档会停止执行和提醒，保留全部历史记录供只读查阅。"), isPresented: $archiveConfirm, titleVisibility: .visible
    ) {
      Button(tr("归档")) { board.action("/goals/archive", ["id": goal.id]) }
    }
    .confirmationDialog(
      tr("删除后将永久清除该目标的全部执行记录和评论，无法恢复。"), isPresented: $deleteConfirm, titleVisibility: .visible
    ) {
      Button(tr("确认删除"), role: .destructive) {
        Task {
          var deleted = false
          await board.perform {
            try await board.api.write("/goals/delete", ["id": goal.id])
            deleted = true
          }
          if deleted { onDeleted() }
        }
      }
    }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if showingComments && !goal.isArchived {
        let draftKey = okrDraft?.okrTarget?.id ?? detachedDraft?.id ?? activeReply
        @Bindable var draft = commentDrafts.draft(for: draftKey)
        CommentComposer(
          board: board,
          goal: goal,
          thread: thread,
          text: $draft.text,
          selection: $draft.selection,
          drafts: draft.attachments,
          okrTarget: Binding(
            get: { okrDraft?.okrTarget },
            set: { target in
              draft.okrTarget = target
              okrDraft = target == nil ? nil : draft
              if target != nil { detachedDraft = nil }
            }),
          detachedDraft: $detachedDraft,
          replying: Binding(get: { activeReply }, set: { replying = $0 }),
          replySource: okrDraft?.okrTarget?.commentCitation(in: goal.okr)
            ?? index.open.first(where: { $0.id == activeReply }).map {
              $0.quote ?? $0.body
            },
          commentHint: commentHint(activeReply: activeReply),
          recipient: recipient,
          draftKey: draftKey,
          focusedDraft: $focusedDraft
        )
        // Keep IME and undo state within a single draft, including when its quote changes.
        .id(draftKey)
      } else if showingComments {
        let notice = tr("已归档目标为只读，取消归档后可继续讨论")
        HStack(spacing: Deernova.space2) {
          ViewThatFits(in: .horizontal) {
            Text(notice)
            Text(tr("只读"))
            Image(systemName: "lock")
          }
          .font(.caption).foregroundStyle(.inkTertiary)
          .accessibilityLabel(notice)
          Spacer(minLength: 0)
          Button(tr("取消归档")) {
            board.action("/goals/unarchive", ["id": goal.id])
          }
          .font(.caption.weight(.medium)).foregroundStyle(Color.link)
          .fixedSize()
          .disabled(board.working)
        }
        .padding(.horizontal, Deernova.pageMargin).padding(.vertical, Deernova.space3)
        .background(.surface)
        .overlay(alignment: .top) { Divider() }
      }
    }
    // Measure the whole page, independent of the tabs. A hardware keyboard can leave room
    // for the tabs, a discussion row and the quoted draft even while the editor has focus.
    .onGeometryChange(for: Bool.self) { page in
      page.size.height < 6 * Deernova.hitMin
    } action: { shortViewport = $0 }
  }

  private var compactHeader: Bool {
    typeSize.isAccessibilitySize || verticalSize == .compact
  }

  private func goalHeader(visibleCount: Int, openCommentsCount: Int) -> some View {
    // The tabs share one scroll view. Only manual switches start at the top.
    let selection = Binding(
      get: { section },
      set: { next in
        guard next != section else { return }
        section = next
        scrollTarget = "goal-top"
      }
    )
    return HStack(spacing: 0) {
      let items: [UnderlineTab<GoalSection>] = [
        UnderlineTab(.overview, title: tr("概览")),
        UnderlineTab(.turns, title: tr("执行历史"), count: visibleCount),
        UnderlineTab(.comments, title: tr("评论"), count: openCommentsCount),
      ]
      ViewThatFits(in: .horizontal) {
        UnderlineTabBar(items: items, selection: selection)
          .fixedSize(horizontal: true, vertical: false)
        // Keep the pinned header to one row when three full labels would obscure the board.
        Menu {
          Picker(tr("概览"), selection: selection) {
            ForEach(items) { item in
              if let count = item.count, count > 0 {
                Text("\(item.title) \(count)").tag(item.value)
              } else {
                Text(item.title).tag(item.value)
              }
            }
          }.labelsHidden()
        } label: {
          HStack(spacing: Deernova.space2) {
            Text(items.first { $0.value == section }?.title ?? tr("概览"))
              .font(.subheadline.weight(.medium))
            Image(systemName: "chevron.down").font(.caption2)
          }
          .foregroundStyle(.ink)
          .frame(minHeight: Deernova.hitMin)
          .padding(.vertical, Deernova.space1)
          .contentShape(.rect)
        }
      }
      // Let the request switch to its icon before the title wraps and moves the list.
      .frame(minHeight: Deernova.hitMin, alignment: .bottomLeading)
      .layoutPriority(1)
      Spacer(minLength: 0)
      if let approval = goal.approval, section != .overview || offscreenApprovalID == approval.id {
        // Open the same request without leaving the result or discussion being read.
        Button {
          readingApprovalID = approval.id
        } label: {
          ViewThatFits(in: .horizontal) {
            Text(tr("等待授权")).font(.caption.weight(.medium)).fixedSize()
            Image(systemName: "hand.raised").font(.caption)
          }
          .frame(minWidth: Deernova.hitMin, minHeight: Deernova.hitMin)
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.leading, Deernova.space2)
        .accessibilityLabel(tr("等待授权"))
        .accessibilityValue(approval.preview)
      }
    }
    .padding(.horizontal, Deernova.pageMargin)
    .overlay(alignment: .bottom) { Divider() }
    .background(.surface)
  }

  private var overviewStatusStrip: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space2) {
        summaryStatus(with: summaryAgent.lineLimit(1))
        Spacer(minLength: Deernova.space2)
        summaryReminder
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        summaryStatus(with: summaryAgent.lineLimit(1))
        summaryReminder
      }
    }
    .padding(.top, Deernova.space3)
    .padding(.bottom, Deernova.space1)
  }

  @ViewBuilder private func goalRoot(
    goalTurns: [ExecutionTurn], visible: [ExecutionTurn], index: DiscussionIndex, reader: ScrollViewProxy
  )
    -> some View
  {
    if section == .overview, typeSize.isAccessibilitySize,
      let results = goal.okr?.keyResults, !results.isEmpty
    {
      OKRResultCounts(results: results).padding(.vertical, Deernova.space2)
    }
    if section != .comments {
      if !goal.error.isEmpty {
        let layout =
          typeSize.isAccessibilitySize
          ? AnyLayout(VStackLayout(alignment: .leading, spacing: Deernova.space2))
          : AnyLayout(HStackLayout(alignment: .top, spacing: Deernova.space2))
        layout {
          HStack(alignment: .top, spacing: Deernova.space2) {
            Image(systemName: "xmark.circle.fill").font(.footnote).padding(.top, 2)
            Text(Preferences.shared.language.diagnostic(goal.error)).font(.footnote)
              .fixedSize(horizontal: false, vertical: true)
          }.frame(maxWidth: .infinity, alignment: .leading)
          if !goal.isArchived && goal.busy != true && ready {
            Button {
              board.action("/goals/start", ["id": goal.id])
            } label: {
              Label(tr("重试"), systemImage: "arrow.clockwise")
                .font(.footnote.weight(.medium)).fixedSize()
            }
            .buttonStyle(.plain)
            .disabled(board.working)
          }
        }
        .foregroundStyle(.danger)
        .padding(Deernova.space3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.dangerSoft, in: RoundedRectangle(cornerRadius: Deernova.radiusMd))
        .padding(.bottom, Deernova.space3)
      } else if !ready && goal.busy != true && !goal.isArchived {
        Text(tr("执行前，请先在电脑上安装并登录 %@。", goal.label))
          .font(.footnote).foregroundStyle(.inkSecondary)
          .padding(.bottom, Deernova.space3)
      }
    }

    switch section {
    case .overview:
      if !compactHeader { overviewStatusStrip }
      let okrCommentCounts = Dictionary(
        grouping: index.open.compactMap { $0.okrTarget?.id },
        by: { $0 }
      ).mapValues(\.count)
      OKRBoard(
        goal: goal,
        turns: goalTurns,
        commentCounts: okrCommentCounts,
        expandedKeys: $expandedOKRKeys,
        decisionExpanded: $decisionExpanded,
        hasDraft: commentDrafts.hasDraft,
        readingAnchor: $readingAnchor, reader: reader,
        openSource: { turnID, anchor in
          readingAnchor = nil
          sourceAnchor = anchor
          openTurn(turnID, false)
        }
      ) { target in
        let draft = commentDrafts.draft(for: target)
        replying = ""
        detachedDraft = draft.okrTarget == nil ? target : nil
        okrDraft = draft.okrTarget == nil ? nil : draft
        section = .comments
        focusedDraft = target.id
        scrollTarget = "goal-top"
      }
      goalSummary(hasTurns: !goalTurns.isEmpty)
    case .turns:
      LazyVStack(alignment: .leading, spacing: 0) {
        turnsList(goalTurns: goalTurns, visible: visible, open: index.open)
      }.scrollTargetLayout()
        .padding(.top, Deernova.space2)
    case .comments:
      LazyVStack(alignment: .leading, spacing: 0) {
        commentsList(goalTurns: goalTurns, index: index)
      }
      .padding(.top, Deernova.space2)
    }
  }

  private func goalSummary(hasTurns: Bool) -> some View {
    let showByDefault =
      !hasTurns && goal.okr?.summary == nil && (goal.okr?.keyResults.isEmpty ?? true)
    let showInfo = Binding(
      get: { infoOverride ?? showByDefault },
      set: { infoOverride = $0 }
    )
    let promptText = (goal.prompt ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let waiting = goal.stateKind == .waiting
    let compact = compactHeader
    return VStack(alignment: .leading, spacing: Deernova.space2) {
      DisclosureGroup(isExpanded: showInfo) {
        if compact {
          VStack(alignment: .leading, spacing: Deernova.space2) {
            summaryAgent
            summaryReminder
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        if !promptText.isEmpty {
          Text(promptText).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
        }
        if let atts = goal.attachments, !atts.isEmpty {
          SavedAttachmentStrip(api: board.api, items: atts)
        }
      } label: {
        if compact && waiting {
          Text(tr("目标信息")).font(.caption).foregroundStyle(.inkSecondary)
        } else if compact, let compactTime = nextReminderTime {
          let time = HStack(spacing: Deernova.space1) {
            Image(systemName: "bell").font(.caption2)
            Text(compactTime).font(.caption).monospacedDigit()
              .fixedSize(horizontal: false, vertical: true)
          }
          summaryStatus(with: time.foregroundStyle(.inkSecondary))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(tr("目标信息"))
            .accessibilityValue("\(goal.stateLabel) \(tr("下次 %@", compactTime))")
        } else if compact {
          summaryState
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(tr("目标信息"))
            .accessibilityValue(goal.stateLabel)
        } else {
          Text(tr("目标信息")).font(.subheadline).foregroundStyle(.inkSecondary)
        }
      }
      .tint(.inkSecondary)
      Divider()
    }
    .padding(.top, Deernova.space3)
    .padding(.bottom, Deernova.space2)
  }

  private var summaryState: some View {
    HStack(spacing: 5) {
      if goal.stateKind == .running {
        ProgressView().controlSize(.mini).tint(.brand)
      } else {
        Circle().fill(goal.stateTone).frame(width: 6, height: 6)
      }
      Text(goal.stateLabel)
    }
    .font(.caption.weight(.medium))
    .foregroundStyle(goal.stateTone)
  }

  private func summaryStatus(with detail: some View) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space2) {
        summaryState.fixedSize()
        detail
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        summaryState
        detail
      }
    }
  }

  private var summaryAgent: some View {
    HStack(spacing: 4) {
      Mark(agentLogoName(goal.agent), size: 12)
      Text(goal.modelName.map { "\(goal.label) / \($0)" } ?? goal.label)
    }
    .font(.caption).foregroundStyle(.inkTertiary)
  }

  @ViewBuilder private var summaryReminder: some View {
    if let reminderText {
      Button {
        editing = true
      } label: {
        HStack(spacing: 4) {
          Image(systemName: "bell").font(.caption2)
          Text(reminderText)
        }
        .font(.caption).monospacedDigit()
        .foregroundStyle(goal.scheduled ? .inkSecondary : .inkTertiary)
      }
      .buttonStyle(.plain)
      .fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder private func turnsList(
    goalTurns: [ExecutionTurn], visible: [ExecutionTurn], open: [Entry]
  ) -> some View {
    let commentCount = goalTurns.reduce(0) { $0 + ($1.source == "comment" ? 1 : 0) }
    let linked = Dictionary(
      grouping: open.filter { $0.turnId != nil }, by: { $0.turnId ?? "" })
    if commentCount > 0 {
      HStack {
        Spacer(minLength: 0)
        Button {
          showCommentTurns.toggle()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "text.bubble").font(.caption2)
            Text("\(tr("含评论")) (\(commentCount))")
          }
          .font(.caption.weight(showCommentTurns ? .medium : .regular)).monospacedDigit()
          .foregroundStyle(showCommentTurns ? .ink : .inkTertiary)
          .padding(.vertical, 4)
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(showCommentTurns ? .isSelected : [])
      }
    }
    if visible.isEmpty {
      VStack(alignment: .leading, spacing: Deernova.space2) {
        Text(commentCount == 0 ? tr("暂无执行记录") : tr("暂无目标推进记录"))
          .font(.subheadline).foregroundStyle(.inkTertiary)
        if commentCount > 0 {
          Button(tr("显示 %@ 条评论执行", commentCount)) {
            showCommentTurns = true
          }
          .font(.footnote).foregroundStyle(Color.link)
        }
      }
      .padding(.vertical, Deernova.space4)
    } else {
      let groups = groupedByDay(visible)
      ForEach(groups) { group in
        let latest = groups.first?.id == group.id
        // Revealing a moved turn must not overwrite the reader's saved choice.
        let expanded = readingDays.contains(group.id) || (dayExpansion[group.localDate] ?? latest)
        Button {
          readingDays.remove(group.id)
          dayExpansion[group.localDate] = !expanded
        } label: {
          HStack(spacing: Deernova.space2) {
            Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2)
            GoalInfoRow(leading: Text(group.label), trailing: Text(tr("%@ 轮", group.turns.count)))
          }.font(.footnote).foregroundStyle(.inkSecondary).frame(minHeight: Deernova.hitMin)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? tr("已展开") : tr("已收起"))
        .onChange(of: latest, initial: true) {
          // Filtering out comment-only days can make an existing header the latest.
          if latest && expanded { readingDays.insert(group.id) }
        }
        Divider()
        if expanded {
          ForEach(group.turns) { item in
            TurnRow(item: item, goal: goal, count: linked[item.id]?.count ?? 0) {
              // A reused row can outlive the group that created its action.
              let date = Date(timeIntervalSince1970: item.timestamp)
              historyOrigin = (item.id, DayGroup.key(for: date, in: today.calendar))
              openTurn(item.id, false)
            }
            if item.id != group.turns.last?.id { Divider() }
          }
        }
      }
    }
  }

  @ViewBuilder private func commentsList(goalTurns: [ExecutionTurn], index: DiscussionIndex)
    -> some View
  {
    // A retried comment keeps its ID and can have several distinct turns.
    let byComment = goalTurns.reduce(into: [String: [ExecutionTurn]]()) { runs, turn in
      if let id = turn.commentId { runs[id, default: []].append(turn) }
    }
    if !index.closed.isEmpty {
      Button {
        showResolved.toggle()
      } label: {
        HStack {
          Text(tr("已解决 %@", index.closed.count))
          Spacer()
          Image(systemName: showResolved ? "chevron.down" : "chevron.right")
            .accessibilityHidden(true)
        }
        .font(.footnote).foregroundStyle(.inkSecondary)
        .frame(minHeight: Deernova.hitMin)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityValue(showResolved ? tr("已展开") : tr("已收起"))
      Divider()
    }
    if index.open.isEmpty && index.closed.isEmpty {
      Text(thread == nil ? tr("这个目标还没有评论") : tr("本轮还没有评论"))
        .foregroundStyle(.inkTertiary).font(.subheadline)
        .padding(.vertical, Deernova.space6)
    }
    // Keep one stable lazy row per thread, even when a whole group changes at once.
    let rows = showResolved ? index.closed + index.open : index.open
    ForEach(rows) { root in
      VStack(alignment: .leading, spacing: 0) {
        discussion(root, index: index, byComment: byComment)
        if root.id != rows.last?.id { Divider() }
      }
    }
  }

  @ViewBuilder private func discussion(
    _ item: Entry, index: DiscussionIndex, byComment: [String: [ExecutionTurn]]
  ) -> some View {
    let source = item.turnId.flatMap { index.turnTitles[$0] }
    CommentThread(
      board: board, goal: goal, root: item, context: thread == nil ? source : nil,
      replies: index.replies[item.id] ?? [], turnsByComment: byComment,
      openRun: { run in
        // Return to the execution link without restoring the keyboard over the saved draft.
        focusedDraft = nil
        discussionOrigin = (item.id, run.id)
        openTurn(run.id, run.callCount > 0)
      },
      reveal: { target in
        if target.kind == "keyResult" {
          expandedOKRKeys.insert(target.key)
        } else if target.kind == "summary" && target.key == "decision" {
          decisionExpanded = true
        }
        section = .overview
        // Include the summary heading and any warning about newer results.
        let progress = target.kind == "summary" && target.key == "progress"
        scrollTarget = progress ? OKRBoard.summaryAnchor : target.id
      },
      reply: {
        okrDraft = nil
        detachedDraft = nil
        replying = item.id
        focusedDraft = item.id
      }
    )
    .background {
      if returningToDiscussion, let origin = discussionOrigin, origin.rootID == item.id {
        Color.clear.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
          guard height > 0, returningToDiscussion, discussionOrigin?.runID == origin.runID else { return }
          returningToDiscussion = false
          discussionOrigin = nil
          scrollTarget = CommentThread.runAnchor(origin.runID)
        }
      }
    }
  }

  // A reply inherits the snapshot on its original discussion, even after resolution.
  private func triggerQuote(for turn: ExecutionTurn) -> OKRTarget? {
    guard turn.source == "comment", let id = turn.commentId,
      let trigger = data.comments.first(where: { $0.goal == goal.id && $0.id == id })
    else { return nil }
    guard let root = trigger.thread else { return trigger.okrTarget }
    return data.comments.first { $0.goal == goal.id && $0.id == root }?.okrTarget
  }

  @ViewBuilder private func turnDetail(
    _ entry: ExecutionTurn, goalTurns: [ExecutionTurn], index: DiscussionIndex, waiting: Bool
  )
    -> some View
  {
    let origin = Text(entry.sourceLabel)
    let outcome = Text(waiting ? tr("等待授权") : entry.outcome)
      .foregroundStyle(waiting ? .warning : entry.tone)
    let timestamp = Text(
      formatTimestamp(Date(timeIntervalSince1970: entry.timestamp), today: today))
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space3) {
        origin
        outcome
        if let elapsed = entry.elapsedText { Text(elapsed) }
        Spacer(minLength: 0)
        timestamp
      }
      VStack(alignment: .leading, spacing: Deernova.space1) {
        origin
        if let elapsed = entry.elapsedText {
          Text("\(outcome)  \(elapsed)")
        } else {
          outcome
        }
        timestamp
      }
    }
    .font(.caption).monospacedDigit().foregroundStyle(.inkTertiary)
    .padding(.top, Deernova.space3)
    .padding(.bottom, Deernova.space1)

    UnderlineTabBar(
      items: [
        UnderlineTab(.body, title: tr("执行记录")),
        UnderlineTab(.tools, title: tr("执行过程"), count: entry.callCount),
        UnderlineTab(.comments, title: tr("评论"), count: index.open.count),
      ],
      selection: $turnSection
    )
    .padding(.bottom, Deernova.space3)

    switch turnSection {
    case .body:
      let canRetry =
        entry.id == goalTurns.first?.id
        && (entry.status == "failed" || entry.status == "interrupted")
        && !goal.isArchived && goal.busy != true && ready
      TurnBody(
        item: entry,
        quoted: triggerQuote(for: entry),
        board: goal.okr,
        waiting: waiting,
        onOpenTools: { turnSection = .tools },
        onRetry: canRetry
          ? {
            board.action("/goals/start", ["id": goal.id])
            dismiss()
          } : nil,
        retrying: board.working
      ).padding(.bottom, Deernova.space4)
    case .tools:
      ToolTimeline(board: board, entry: entry).id(entry.id)
        .padding(.bottom, Deernova.space4)
    case .comments:
      commentsList(goalTurns: goalTurns, index: index)
    }
  }
}

private extension Approval {
  var preview: String { String(title.prefix { !$0.isNewline }.prefix(60)) }
}

private struct GoalApproval: View {
  let board: Board
  let goalID: String
  let approval: Approval

  @Binding var readerID: String?
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    // Keep the options with the full request. A preview can only open the reader.
    ViewThatFits(in: .horizontal) {
      if !typeSize.isAccessibilitySize && !approval.title.contains(where: \.isNewline) {
        VStack(alignment: .leading, spacing: Deernova.space2) {
          heading
          request
          HStack(spacing: Deernova.space2) { options }
        }
      }
      Button {
        readerID = approval.id
      } label: {
        HStack(spacing: Deernova.space2) {
          VStack(alignment: .leading, spacing: Deernova.space1) {
            heading.fixedSize(horizontal: false, vertical: true)
            if typeSize < .accessibility3 {
              Text(approval.title).font(.caption).lineLimit(1).foregroundStyle(.inkSecondary)
            }
          }
          Spacer(minLength: 0)
          Image(systemName: "chevron.right").font(.caption).foregroundStyle(.inkSecondary)
        }.frame(minHeight: Deernova.hitMin).contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(tr("请求授权"))
      .accessibilityValue(approval.preview)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(Deernova.space3)
    .background(.canvas, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
    .padding(.top, Deernova.space2)
  }

  var details: some View {
    GoalDetailReader(title: tr("授权请求内容")) {
      VStack(alignment: .leading, spacing: Deernova.space3) {
        request
        VStack(spacing: Deernova.space2) { options }
      }
    }
  }

  private var heading: some View {
    HStack(spacing: 6) {
      Circle().fill(.warning).frame(width: 7, height: 7)
      Text(tr("请求授权")).font(.footnote.weight(.semibold))
    }
  }

  private var request: some View {
    Text(approval.title).font(.footnote).textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .padding(Deernova.space2)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.radiusSm))
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(tr("授权请求内容"))
      .accessibilityValue(approval.title)
      .accessibilityAddTraits(.isStaticText)
  }

  private var options: some View {
    ForEach(approval.options, id: \.optionId) { opt in
      let primary = opt.kind == "allow_once"
      Button {
        readerID = nil
        board.action(
          "/permission", ["id": goalID, "request": approval.id, "option": opt.optionId])
      } label: {
        Text(primary ? tr("仅允许这次") : opt.kind == "reject_once" ? tr("拒绝这次") : opt.name)
          .font(.subheadline.weight(.medium))
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, Deernova.space3)
          .padding(.vertical, Deernova.space1)
          .frame(maxWidth: .infinity, minHeight: Deernova.buttonHeightMd)
          .foregroundStyle(primary ? .onAccent : .ink)
          .background(
            primary ? Color.ink : Color.surfaceRaised,
            in: RoundedRectangle(cornerRadius: Deernova.cardRadius)
          )
          .frame(minHeight: Deernova.hitMin)
          .contentShape(.rect)
      }.buttonStyle(.plain).disabled(board.working)
    }
  }
}

struct GoalQuoteBounds: PreferenceKey {
  static var defaultValue: Anchor<CGRect>? { nil }
  static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
    value = nextValue() ?? value
  }
}

struct GoalDetailReader<Content: View>: View {
  let title: String
  @ViewBuilder let content: () -> Content
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var jump: UnitPoint?
  @State private var readingEnd = false
  @State private var suspendedPosition: Position?

  private struct Position: Equatable {
    let height: CGFloat
    let viewport: CGRect
    let quote: CGRect

    var overflow: CGFloat { height - viewport.height }
    var atEnd: Bool { viewport.maxY >= height - 1 }

    func reflowed(from old: Position) -> Bool {
      // Rotation can report the same bounds with rounding noise mid-scroll.
      abs(quote.minY - old.quote.minY) > 1 || abs(quote.height - old.quote.height) > 1
        || abs(viewport.height - old.viewport.height) > 1
    }
  }

  private func followQuote(_ bounds: Anchor<CGRect>, reader: ScrollViewProxy) -> some View {
    GeometryReader { geometry in
      if let viewport = geometry.bounds(of: .scrollView) {
        let position = Position(height: geometry.size.height, viewport: viewport, quote: geometry[bounds])
        Color.clear.onChange(of: scenePhase == .active ? position : nil) { old, new in
          // Rotation and a new measurement can both reflow the text before the scene resumes.
          guard let new else {
            suspendedPosition = old
            return
          }
          guard let old = old ?? suspendedPosition else { return }
          suspendedPosition = nil
          // Remember the end across a refresh that briefly fits on one screen.
          guard new.overflow > 1 else { return }
          defer { readingEnd = new.atEnd }
          guard new.reflowed(from: old) else { return }
          if readingEnd {
            // During rotation the old offset can lie past the new end before SwiftUI adjusts it.
            reader.scrollTo("detail", anchor: .bottom)
            return
          }
          // Preserve the point in the original quote under the middle of the viewport.
          // Scrolling through the current measurement must never follow the quote.
          guard old.viewport.minY > 1, old.quote.height > 0,
            old.viewport.midY >= old.quote.minY else { return }
          let fraction = (old.viewport.midY - old.quote.minY) / old.quote.height
          let center = new.quote.minY + new.quote.height * fraction
          let offset = min(new.overflow, max(0, center - new.viewport.height / 2))
          if abs(offset - new.viewport.minY) > 1 {
            reader.scrollTo("detail", anchor: UnitPoint(x: 0.5, y: offset / new.overflow))
          }
        }
      }
    }.allowsHitTesting(false)
  }

  var body: some View {
    ScrollViewReader { proxy in
      VStack(spacing: 0) {
        HStack(spacing: Deernova.space2) {
          if let jump {
            Button {
              withAnimation(reduceMotion ? nil : .default) {
                proxy.scrollTo("detail", anchor: jump)
              }
            } label: {
              Image(systemName: jump == .top ? "arrow.up.to.line" : "arrow.down.to.line")
                .frame(width: Deernova.hitMin, height: Deernova.hitMin)
                .contentShape(.rect)
            }
            .accessibilityLabel(jump == .top ? tr("回到顶部") : tr("跳到末尾"))
          } else {
            Color.clear.frame(width: Deernova.hitMin, height: Deernova.hitMin)
          }
          Text(title).font(.headline).multilineTextAlignment(.center)
            .frame(maxWidth: .infinity).accessibilityAddTraits(.isHeader)
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark").frame(width: Deernova.hitMin, height: Deernova.hitMin)
              .contentShape(.rect)
          }.accessibilityLabel(tr("关闭"))
        }
        .buttonStyle(.plain).foregroundStyle(.ink)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, Deernova.space2).padding(.vertical, Deernova.space1)
        Divider()
        ScrollView {
          content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Deernova.pageMargin).textSelection(.enabled)
            .id("detail")
            .onGeometryChange(for: UnitPoint?.self) { geometry in
              guard let viewport = geometry.bounds(of: .scrollView),
                geometry.size.height > viewport.height + 1
              else { return nil }
              return viewport.maxY >= geometry.size.height - 1 ? .top : .bottom
            } action: {
              jump = $0
            }
            .overlayPreferenceValue(GoalQuoteBounds.self) { bounds in
              if let bounds { followQuote(bounds, reader: proxy) }
            }
        }
      }
      .background(.surface)
    }
  }
}

private struct CommentComposer: View {
  let board: Board
  let goal: Goal
  let thread: String?
  @Binding var text: String
  @Binding var selection: Range<String.Index>?
  @Bindable var drafts: AttachmentDrafts
  @Binding var okrTarget: OKRTarget?
  @Binding var detachedDraft: OKRTarget?
  @Binding var replying: String
  let replySource: String?
  let commentHint: String
  let recipient: String
  let draftKey: String
  @FocusState.Binding var focusedDraft: String?
  private var composing: Bool { focusedDraft == draftKey }
  @State private var inputReady = false
  @State private var hasMarkedText = false
  @State private var dismissedMentionAt: Int?
  @State private var readingCitation = false
  @State private var contextHeight: CGFloat = 0
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.verticalSizeClass) private var verticalSize

  private var hasDraftContent: Bool {
    !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !drafts.items.isEmpty
  }

  private var editRange: Range<String.Index> {
    guard let selection,
      let start = String.Index(selection.lowerBound, within: text),
      let end = String.Index(selection.upperBound, within: text)
    else { return text.endIndex..<text.endIndex }
    return start..<end
  }

  @ViewBuilder private var input: some View {
    if #available(iOS 18, *) {
      let cursor = Binding<TextSelection?>(
        get: {
          guard inputReady, let selection else { return nil }
          return selection.isEmpty
            ? TextSelection(insertionPoint: selection.lowerBound) : TextSelection(range: selection)
        },
        set: { value in
          // Initial focus can report a temporary caret before the draft is displayed.
          guard inputReady else { return }
          if case let .selection(range) = value?.indices {
            selection = range
          } else {
            selection = nil
          }
        })
      TextField(commentHint, text: $text, selection: cursor, axis: .vertical)
        .onAppear { inputReady = true }
        .onDisappear { inputReady = false }
    } else {
      TextField(commentHint, text: $text, axis: .vertical)
    }
  }

  // Match and replace only up to the caret. The rest of the draft isn't part of the query.
  private var mentionAtCursor: ActiveMentionMatch? {
    let range = editRange
    guard range.isEmpty else { return nil }
    return activeMentionMatch(in: String(text[..<range.lowerBound]))
  }

  private func insertMention(_ path: String? = nil) {
    let range = editRange
    var prefix = String(text[..<range.lowerBound])
    var suffix = text[range.upperBound...]
    if let path {
      applyMention(path, to: &prefix)
      if suffix.first == " " { suffix = suffix.dropFirst() }
    } else {
      insertMentionTrigger(into: &prefix)
    }
    if #available(iOS 18, *) {
      // The multiline field edits UTF-16. A UTF-8 index after a Chinese filename can
      // put the next keystroke past the suffix, even though the mention itself is correct.
      let units = Array((prefix + suffix).utf16)
      text = NSString(characters: units, length: units.count) as String
      let caret = String.Index(utf16Offset: prefix.utf16.count, in: text)
      selection = caret..<caret
    } else {
      text = prefix
    }
    dismissedMentionAt = nil
  }

  private var mentionAttachments: [MentionAttachmentItem] {
    var list: [MentionAttachmentItem] = drafts.items.map {
      MentionAttachmentItem(id: $0.id.uuidString, name: $0.name, isImage: $0.isImage)
    }
    for att in goal.attachments ?? [] {
      list.append(
        MentionAttachmentItem(id: "goal:\(att.id)", name: att.displayName, isImage: att.isImage))
    }
    return list
  }

  private func citationPreview(_ text: String) -> some View {
    ViewThatFits(in: .vertical) {
      Text(text).fixedSize(horizontal: false, vertical: true)
      Button {
        readingCitation = true
      } label: {
        HStack(spacing: Deernova.space1) {
          Text(text).lineLimit(2).truncationMode(.middle)
          Image(systemName: "arrow.up.left.and.arrow.down.right")
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge).accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityHint(tr("展开全文"))
    }
    .font(.caption).foregroundStyle(.inkSecondary)
    .frame(height: Deernova.hitMin).frame(maxWidth: .infinity, alignment: .leading)
  }

  private func context(current: OKRTarget?, changed: Bool) -> some View {
    let compact = verticalSize == .compact
    let compareInSheet = changed && (typeSize.isAccessibilitySize || compact)
    let largeSummary = typeSize.isAccessibilitySize && okrTarget?.kind == "summary"
    let previous = (current ?? detachedDraft)?.pointsToPreviousSummary(in: goal.okr) == true
    let comparison = current.map {
      previous ? $0.commentCitation(in: goal.okr) : tr("现值 %@", $0.citation(in: goal.okr))
    }
    let useValue = previous ? tr("引用上次摘要") : tr("引用新值")
    let viewValue = previous ? tr("查看上次摘要") : tr("查看当前值")
    let details =
      compact
      ? AnyLayout(HStackLayout(spacing: Deernova.space2))
      : AnyLayout(VStackLayout(spacing: Deernova.space2))
    return VStack(spacing: compact ? Deernova.space1 : Deernova.space2) {
      if let source = replySource {
        let cancelSize = okrTarget == nil ? 32 : Deernova.hitMin
        HStack(spacing: Deernova.space2) {
          if compareInSheet || largeSummary {
            let action = current == nil ? tr("此项已清空，请取消引用") : viewValue
            Button {
              readingCitation = true
            } label: {
              HStack(spacing: Deernova.space2) {
                // A one-line middle truncation can leave just “上次…已达标”.
                if compareInSheet {
                  Text(action)
                } else if previous, let target = okrTarget {
                  Text(tr("上次摘要") + " · " + target.label)
                } else {
                  Text(source).lineLimit(2)
                }
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                  .dynamicTypeSize(...DynamicTypeSize.xxxLarge).accessibilityHidden(true)
              }
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading)
              .contentShape(.rect)
            }
            .font(.caption).foregroundStyle(.ink).buttonStyle(.plain)
            .accessibilityLabel(compareInSheet ? action : source)
            .accessibilityHint(tr("展开全文"))
          } else if okrTarget != nil {
            citationPreview(source)
          } else {
            Text(source).font(.caption).foregroundStyle(.inkSecondary).lineLimit(1)
            Spacer()
          }
          Button {
            detachedDraft = hasDraftContent ? okrTarget : nil
            replying = ""
            okrTarget = nil
          } label: {
            Image(systemName: "xmark").font(.caption).foregroundStyle(.inkTertiary)
              .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
              .frame(width: cancelSize, height: cancelSize)
              .contentShape(.rect)
          }.disabled(board.working)
            .accessibilityLabel(okrTarget == nil ? tr("取消回复") : tr("取消引用"))
        }
        .padding(.leading, Deernova.space3)
        .background(.canvas, in: RoundedRectangle(cornerRadius: Deernova.radiusMd))
        .sheet(isPresented: $readingCitation) {
          GoalDetailReader(title: tr("评论引用")) {
            VStack(alignment: .leading, spacing: Deernova.space3) {
              Text(source)
              if changed {
                Divider()
                Text(comparison ?? tr("此项已清空，请取消引用"))
                if compareInSheet, let current {
                  Button(useValue) {
                    okrTarget = current
                    readingCitation = false
                  }
                  .buttonStyle(.bordered).tint(.ink).font(.callout.weight(.medium))
                  .frame(minHeight: Deernova.hitMin)
                  .disabled(board.working)
                }
              }
            }
          }.presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        }
      }
      if let detachedDraft, let available = goal.okr?.currentTarget(for: detachedDraft) {
        VStack(alignment: .leading, spacing: 0) {
          Text(tr("未引用 · %@", available.commentCitation(in: goal.okr)))
            .foregroundStyle(.inkSecondary).fixedSize(horizontal: false, vertical: true)
          Button(previous ? tr("引用上次摘要") : tr("引用当前值")) { okrTarget = available }
            .foregroundStyle(.ink).frame(minHeight: Deernova.hitMin).disabled(board.working)
        }
        .font(.caption).frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, Deernova.space3)
      }
      if changed && !compareInSheet {
        HStack(spacing: Deernova.space2) {
          if let current, let comparison {
            citationPreview(comparison)
            Button(useValue) {
              okrTarget = current
            }
            .foregroundStyle(.ink).frame(minHeight: Deernova.hitMin).fixedSize()
            .disabled(board.working)
          } else {
            Text(tr("此项已清空，请取消引用"))
          }
        }
        .font(.caption).foregroundStyle(.inkSecondary)
        .padding(.horizontal, Deernova.space3)
      }
      details {
        DraftAttachmentStrip(
          api: nil,
          existing: [],
          drafts: drafts.items,
          onRemoveExisting: nil,
          onRemoveDraft: drafts.remove,
          thumbnailSize: compact ? 40 : 52
        )
        if composing || hasDraftContent {
          Text(hasMarkedText ? tr("请先完成选词") : recipient).font(.caption).foregroundStyle(.inkTertiary)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Deernova.space2)
        }
      }
      if let fileError = drafts.error {
        Text(fileError)
          .font(.caption).foregroundStyle(.danger)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, Deernova.space2)
      }
    }
  }

  var body: some View {
    let current = okrTarget.flatMap { goal.okr?.currentTarget(for: $0) }
    let changed = okrTarget?.text != current?.text || okrTarget?.status != current?.status
    let mention = composing && !hasMarkedText ? mentionAtCursor : nil
    let compact = verticalSize == .compact
    let controlSize = typeSize.isAccessibilitySize ? Deernova.hitMin : 36
    VStack(spacing: compact ? Deernova.space1 : Deernova.space2) {
      if let match = mention, dismissedMentionAt != match.startOffset {
        MentionSuggestBar(
          api: board.api,
          projectId: goal.project,
          cwd: goal.execution?.cwd ?? "",
          query: match.query,
          attachments: mentionAttachments,
          onSelect: { path in insertMention(path) },
          onDismiss: {
            dismissedMentionAt = match.startOffset
          }
        )
      } else if replySource != nil || composing || hasDraftContent || drafts.error != nil {
        // Keep the input above the keyboard even when the quote and attachments can't fit.
        ScrollView {
          context(current: current, changed: changed)
            .onGeometryChange(for: CGFloat.self) {
              $0.size.height
            } action: {
              contextHeight = $0
            }
        }
        .frame(maxHeight: contextHeight)
        .scrollBounceBehavior(.basedOnSize, axes: .vertical)
        .scrollDismissesKeyboard(.interactively)
      }
      HStack(alignment: .bottom, spacing: Deernova.space1) {
        let remaining = max(0, maxUploadAttachments - drafts.items.count)
        Menu {
          Button {
            drafts.pickingPhotos = true
          } label: {
            Label(tr("选择照片"), systemImage: "photo")
          }
          Button {
            drafts.pickingFiles = true
          } label: {
            Label(tr("选择文件"), systemImage: "paperclip")
          }
        } label: {
          Image(systemName: "plus")
            .font(.body)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(remaining > 0 ? .inkSecondary : .inkTertiary)
            .frame(width: typeSize.isAccessibilitySize ? controlSize : 34, height: controlSize)
            .contentShape(.rect)
        }
        .disabled(board.working || remaining == 0)
        .padding(.leading, Deernova.space1)
        .accessibilityLabel(tr("添加文件"))

        input
          .font(.callout)
          .lineLimit(1...(compact ? 1 : typeSize.isAccessibilitySize ? 2 : 5))
          .focused($focusedDraft, equals: draftKey)
          // SwiftUI's binding includes provisional IME text before the candidate is committed.
          .onReceive(
            NotificationCenter.default.publisher(for: UITextView.textDidChangeNotification)
              .merge(with: NotificationCenter.default.publisher(for: UITextField.textDidChangeNotification))
          ) { notification in
            guard composing, let editor = notification.object as? (UIView & UITextInput),
              editor.isFirstResponder
            else { return }
            hasMarkedText = editor.markedTextRange != nil
          }
          .onChange(of: composing) { _, focused in
            if !focused { hasMarkedText = false }
          }
          .padding(.vertical, compact ? 0 : Deernova.space2)
          .padding(.leading, Deernova.space1).frame(minHeight: 36)

        if composing && (compact || typeSize.isAccessibilitySize) {
          Button {
            focusedDraft = nil
          } label: {
            Image(systemName: "keyboard.chevron.compact.down")
              .font(.subheadline).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
              .foregroundStyle(.inkSecondary)
              .frame(width: Deernova.hitMin, height: controlSize).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(tr("收起键盘"))
        }

        Button {
          insertMention()
          focusedDraft = draftKey
        } label: {
          Image(systemName: "at")
            .font(.subheadline)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(.inkSecondary)
            .frame(width: typeSize.isAccessibilitySize ? controlSize : 32, height: controlSize)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(board.working || hasMarkedText)
        .accessibilityLabel(tr("引用文件"))

        let allowed = !board.working && hasDraftContent && !changed && !hasMarkedText
        Button {
          comment(citation: current)
        } label: {
          Image(systemName: "arrow.up")
            .font(.subheadline.weight(.semibold))
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(allowed ? Color.onAccent : Color.inkTertiary)
            .frame(width: 30, height: 30)
            .background(allowed ? Color.ink : Color.canvas, in: Circle())
            .frame(width: controlSize, height: controlSize).contentShape(.rect)
        }.accessibilityLabel(recipient).buttonStyle(.plain).disabled(!allowed)
      }
      .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.composerRadius))
      .fixedSize(horizontal: false, vertical: true)
      .overlay {
        RoundedRectangle(cornerRadius: Deernova.composerRadius).strokeBorder(
          .line, lineWidth: Deernova.strokeLine
        ).allowsHitTesting(false)
      }
    }
    .padding(.horizontal, Deernova.space3)
    .padding(.vertical, compact ? Deernova.space1 : Deernova.space2)
    .background(.surface)
    .toolbar(compact && composing ? .hidden : .automatic, for: .navigationBar)
    .overlay(alignment: .top) { Divider() }
    .onChange(of: okrTarget) { _, _ in dismissedMentionAt = nil }
    .onChange(of: mention?.startOffset) { dismissedMentionAt = nil }
    .attachmentPickers(drafts, existingCount: 0)
  }

  private func comment(citation: OKRTarget?) {
    let content = text
    let targetReply = replying
    let selected = okrTarget
    let detached = detachedDraft
    let pendingItems = drafts.items
    let sentIds = Set(pendingItems.map(\.id))
    Task {
      await board.perform {
        let uploads = await encodeDraftUploads(pendingItems)
        let fields = Comment(
          id: goal.id, body: content, turnId: thread ?? "", thread: targetReply,
          okrTarget: citation,
          attachments: uploads.isEmpty ? nil : uploads)
        let _: Reply = try await board.api.post("/comments", body: fields)
        if text == content {
          selection = nil
          text = ""
        }
        if replying == targetReply { replying = "" }
        if okrTarget == selected { okrTarget = nil }
        if detachedDraft == detached { detachedDraft = nil }
        drafts.remove(ids: sentIds)
      }
    }
  }

  private struct Comment: Encodable, Sendable {
    let id, body, turnId: String
    let thread: String
    let okrTarget: OKRTarget?
    let attachments: [FileUpload]?
  }
  private struct Reply: Decodable { let id: String? }
}
