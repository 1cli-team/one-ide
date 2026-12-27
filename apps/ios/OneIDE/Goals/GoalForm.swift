import SwiftUI

struct GoalForm: View {
  let board: Board
  let project: Project
  let agents: [Agent]
  let created: (String) -> Void
  @Environment(\.dismiss) var dismiss
  @State private var agent: String
  @State private var title = ""
  @State private var prompt = ""
  @State private var existingAttachments: [Attachment] = []
  @State private var drafts = AttachmentDrafts()
  @State private var dismissedMentionAt: Int?
  @FocusState private var promptFocused: Bool
  @State private var remind = true
  @State private var interval = "30"
  private var minutes: Int { Int(interval) ?? 0 }
  private var validInterval: Bool { !remind || (1...525600).contains(minutes) }
  @State private var reminder = tr(
    "先核对当前 OKR，按证据继续推进。用 record_event 记录关键过程，用 upsert_key_result 更新实测结果，用 set_goal_summary 刷新现状和下一步。全部达标后继续复测和发现问题。"
  )
  @State private var fields: [Field] = []
  @State private var options: [String: String] = [:]
  @State private var mistake: String?
  @State private var preview = false
  @State private var loading = false
  @State private var configError: String?
  @State private var saving = false
  @State private var loadTicket = 0

  let goal: Goal?
  @State private var cwd = ""
  @State private var choosing = false
  var locked: Bool { goal?.busy == true || !(goal?.session ?? "").isEmpty }
  var invalidOptions: Bool {
    !fields.isEmpty
      && options.contains { key, value in
        !fields.contains { field in field.id == key && field.values.contains { $0.value == value } }
      }
  }
  struct Draft: Encodable, Sendable {
    let project, title, prompt, agent, reminder: String
    let minutes: Int
    let send: Bool
    let id: String?
    let execution: Execution
    let attachments: [FileUpload]?
    let keepAttachments: [String]?
  }
  struct Created: Decodable { let id: String }

  init(
    board: Board, project: Project, agents: [Agent], goal: Goal? = nil,
    created: @escaping (String) -> Void
  ) {
    self.board = board
    self.project = project
    self.agents = agents
    self.created = created
    self.goal = goal
    if let goal {
      _title = State(initialValue: goal.title)
      _prompt = State(initialValue: goal.prompt ?? "")
      _remind = State(initialValue: goal.minutes > 0)
      _interval = State(initialValue: String(goal.minutes > 0 ? goal.minutes : 30))
      if let reminder = goal.reminder, !reminder.isEmpty {
        _reminder = State(initialValue: reminder)
      }
      _cwd = State(initialValue: goal.execution?.cwd ?? "")
      _options = State(initialValue: goal.execution?.options ?? [:])
      _existingAttachments = State(initialValue: goal.attachments ?? [])
    }
    _agent = State(initialValue: goal?.agent ?? agents.first(where: { $0.ready })?.name ?? "Codex")
  }

  private var totalAttachmentCount: Int { existingAttachments.count + drafts.items.count }

  private var activeMention: ActiveMentionMatch? {
    guard let match = activeMentionMatch(in: prompt) else { return nil }
    if dismissedMentionAt == match.startOffset { return nil }
    return match
  }

  private var mentionAttachments: [MentionAttachmentItem] {
    var list: [MentionAttachmentItem] = existingAttachments.map {
      MentionAttachmentItem(id: $0.id, name: $0.displayName, isImage: $0.isImage)
    }
    for item in drafts.items {
      list.append(
        MentionAttachmentItem(id: item.id.uuidString, name: item.name, isImage: item.isImage))
    }
    return list
  }

  var ready: Bool { board.snapshot?.agents.first(where: { $0.name == agent })?.ready == true }
  var valid: Bool {
    !saving && validInterval && (!invalidOptions || goal?.busy == true)
      && ![title, prompt, remind ? reminder : "-"].contains {
        $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      }
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Picker(
            "Agent",
            selection: Binding(
              get: { agent },
              set: {
                agent = $0
                options = [:]
              })
          ) { ForEach(agents) { a in Text(a.label).tag(a.name) } }
          .pickerStyle(.segmented).disabled(locked)
          TextField(tr("目标名称"), text: $title).font(.headline)
          TextField(tr("告诉 Agent 要完成什么"), text: $prompt, axis: .vertical)
            .lineLimit(3...12)
            .focused($promptFocused)
          if let match = activeMention {
            MentionSuggestBar(
              api: board.api,
              projectId: project.id,
              cwd: cwd,
              query: match.query,
              attachments: mentionAttachments,
              inForm: true,
              onSelect: { path in
                applyMention(path, to: &prompt)
                dismissedMentionAt = nil
              },
              onDismiss: {
                dismissedMentionAt = match.startOffset
              }
            )
            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
          }
          if !existingAttachments.isEmpty || !drafts.items.isEmpty {
            DraftAttachmentStrip(
              api: board.api,
              existing: existingAttachments,
              drafts: drafts.items,
              onRemoveExisting: { id in
                existingAttachments.removeAll { $0.id == id }
                drafts.error = nil
              },
              onRemoveDraft: drafts.remove
            )
          }
          if let fileError = drafts.error {
            Text(fileError).font(.footnote).foregroundStyle(.danger)
          }
          HStack(spacing: Deernova.space4) {
            let remaining = max(0, maxUploadAttachments - totalAttachmentCount)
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
              Label(tr("添加文件"), systemImage: "paperclip")
                .font(.footnote)
                .foregroundStyle(remaining > 0 ? .inkSecondary : .inkTertiary)
            }
            .disabled(remaining == 0)
            Button {
              dismissedMentionAt = nil
              insertMentionTrigger(into: &prompt)
              promptFocused = true
            } label: {
              Label(tr("引用文件"), systemImage: "at")
                .font(.footnote)
                .foregroundStyle(.inkSecondary)
            }
            .buttonStyle(.plain)
            Spacer(minLength: 0)
          }
        }
        Section {
          Button {
            choosing = true
          } label: {
            LabeledContent(
              tr("工作区"),
              value: cwd.isEmpty || cwd == project.path
                ? project.name
                : cwd.hasPrefix(project.path + "/")
                  ? String(cwd.dropFirst(project.path.count + 1)) : cwd)
          }.buttonStyle(.borderless).disabled(locked)
          if invalidOptions && goal?.busy != true { Button(tr("配置已失效，恢复默认")) { options = [:] } }
          Group {
            if !ready {
              Text(tr("可先保存，在电脑端配置 Agent 后执行。")).font(.footnote).foregroundStyle(.inkSecondary)
            } else if loading {
              Text(tr("正在读取配置…")).foregroundStyle(.inkSecondary)
            } else if preview {
              Button(tr("读取配置")) { Task { await load(true) } }
              Text(tr("会建立一个空会话，不发送提示词。")).font(.footnote)
            } else if configError != nil {
              Button(tr("重新读取配置")) { Task { await load(false) } }
            } else if fields.isEmpty {
              Text(tr("使用 Agent 默认配置")).foregroundStyle(.inkSecondary)
            } else {
              ForEach(fields.filter { !$0.advanced }) { field in setting(field) }
              if fields.contains(where: { $0.advanced }) {
                DisclosureGroup(tr("更多设置")) {
                  ForEach(fields.filter { $0.advanced }) { field in setting(field) }
                }
              }
            }
          }.disabled(goal?.busy == true)
          if let configError { Text(configError).foregroundStyle(.danger) }
        }
        Section {
          Toggle(tr("定时提醒"), isOn: $remind)
          if remind {
            LabeledContent(tr("间隔（分钟）")) {
              TextField(tr("分钟数"), text: $interval).keyboardType(.numberPad)
                .multilineTextAlignment(.trailing).monospacedDigit()
            }
            if !validInterval {
              Text(tr("请输入 1 至 525600 之间的整数。")).font(.footnote).foregroundStyle(.danger)
            }
            Group {
              if let goal, goal.isArchived {
                Text(tr("目标已归档，提醒已停止"))
              } else if let goal, goal.isActive && goal.busy == true {
                Text(tr("本轮结束后重新计时"))
              } else if let goal, goal.isActive, goal.minutes == minutes, let next = goal.next,
                next > 0
              {
                Text(
                  tr(
                    "下次 %@（结束后重新计时）",
                    Date(timeIntervalSince1970: next).formatted(
                      .dateTime.month().day().hour().minute().locale(Preferences.shared.locale))))
              } else if let goal, goal.isResting && goal.hasSession && goal.minutes == minutes {
                Text(tr("提醒已暂停，继续执行后恢复"))
              } else {
                Text(tr("每轮结束后间隔触发"))
              }
            }.font(.footnote).foregroundStyle(.inkSecondary)
            TextField(tr("提醒提示词"), text: $reminder, axis: .vertical).lineLimit(2...6)
          }
        }
        if let mistake = mistake ?? board.issue { Text(mistake).foregroundStyle(.danger) }
      }.listSectionSpacing(Deernova.space4).scrollDismissesKeyboard(.interactively)
        .scrollContentBackground(.hidden).background(.canvas)
        .disabled(saving).navigationTitle(
          goal == nil ? tr("新建目标") : tr("编辑目标")
        )
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
          if ready && goal == nil {
            Button {
              save(true)
            } label: {
              Text(tr("创建并执行")).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large).foregroundStyle(.onAccent)
            .disabled(!valid || loading || configError != nil)
            .padding(.horizontal, Deernova.pageMargin).padding(.vertical, Deernova.space2)
            .background(.canvas)
          }
        }
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(tr("取消")) { dismiss() }.disabled(saving)
          }
          ToolbarItem(placement: .confirmationAction) {
            Button(tr("保存")) { save(false) }.disabled(!valid)
          }
        }
        .interactiveDismissDisabled(saving)
        .sheet(isPresented: $choosing) {
          DirectoryPicker(api: board.api, root: project.path, project: project) { selected in
            let location =
              selected.isEmpty ? "" : (project.path as NSString).appendingPathComponent(selected)
            guard location != cwd else { return }
            cwd = location
            options = [:]
          }
        }
        .task(id: [agent, cwd, String(ready)]) { await load(false) }
        .onChange(of: prompt) { _, newValue in
          if let dismissed = dismissedMentionAt,
            activeMentionMatch(in: newValue)?.startOffset != dismissed
          {
            dismissedMentionAt = nil
          }
        }
        .attachmentPickers(drafts, existingCount: existingAttachments.count)
    }
  }

  @ViewBuilder func setting(_ field: Field) -> some View {
    let selected = options[field.id] ?? field.current
    Picker(field.label, selection: Binding(get: { selected }, set: { options[field.id] = $0 })) {
      ForEach(field.values, id: \.value) { choice in Text(field.title(choice)).tag(choice.value) }
    }
    if field.category == "mode",
      let detail = field.values.first(where: { $0.value == selected })?.description
    {
      let descriptions = [
        "Requires approval to edit files and access the internet.": "编辑文件和访问网络前需要批准。",
        "Edit workspace files; ask before writing outside the workspace or accessing the network.":
          "可编辑工作区文件。写入工作区外部或访问网络前会先询问。",
        "Only ask for actions detected as potentially unsafe": "仅在检测到操作可能不安全时询问。",
        "Unrestricted access to the internet and any file on your computer": "可不受限制地访问网络和电脑上的所有文件。",
        "Ask before edits and commands, per your permission settings.":
          "按权限设置，在编辑文件和执行命令前询问。",
        "Approve file edits in the workspace without asking.": "自动批准工作区内的文件编辑，执行命令前仍会询问。",
        "Approve edits and safe commands; ask before irreversible actions.":
          "自动批准编辑和安全命令，不可逆操作前会询问。",
        "Plan carefully before executing a task.": "执行任务前先制定详细计划。",
        "Auto-approve all tool permission requests.": "自动批准所有工具权限请求，不再逐次询问。",
      ]
      Text(Preferences.shared.language == .english ? detail : descriptions[detail] ?? detail).font(
        .footnote
      ).foregroundStyle(.inkSecondary)
    }
  }

  func load(_ create: Bool) async {
    loadTicket += 1
    let ticket = loadTicket
    let target = agent
    let dir = cwd
    let params = ["project": project.id, "agent": target, "id": goal?.id ?? "", "path": dir]
    if !create {
      preview = false
      fields = []
    }
    configError = nil
    loading = ready
    guard ready else { return }
    do {
      let config: Configuration
      if create {
        config = try await board.api.post("/agents/options", body: params)
      } else {
        config = try await board.api.get("/agents/options", query: params)
      }
      guard ticket == loadTicket, agent == target, dir == cwd, !Task.isCancelled else { return }
      fields = config.options ?? []
      preview = config.preview == true
      for f in fields
      where ["model", "mode", "thought_level"].contains(f.category)
        && f.values.contains(where: { $0.value == f.current })
      {
        options[f.id] = options[f.id] ?? f.current
      }
    } catch {
      if ticket == loadTicket && agent == target && dir == cwd && !Task.isCancelled {
        configError = error.localizedDescription
      }
    }
    if ticket == loadTicket && agent == target && dir == cwd && !Task.isCancelled {
      loading = false
    }
  }

  func save(_ send: Bool) {
    guard !saving else { return }
    saving = true
    mistake = nil
    var execution = Execution(cwd: cwd, options: options)
    if let goal, goal.busy == true, let current = goal.execution { execution = current }
    let pendingItems = drafts.items
    let keepIds = goal == nil ? nil : existingAttachments.map(\.id)
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedReminder = reminder.trimmingCharacters(in: .whitespacesAndNewlines)
    let targetPath = goal == nil ? "/goals" : "/goals/edit"
    Task {
      defer { saving = false }
      do {
        let uploads = await encodeDraftUploads(pendingItems)
        let draft = Draft(
          project: project.id, title: trimmedTitle, prompt: trimmedPrompt, agent: agent,
          reminder: trimmedReminder, minutes: remind ? minutes : 0, send: send, id: goal?.id,
          execution: execution, attachments: uploads.isEmpty ? nil : uploads,
          keepAttachments: keepIds)
        let result: Created = try await board.api.post(targetPath, body: draft)
        await board.refresh()
        created(result.id)
      } catch { mistake = error.localizedDescription }
    }
  }
}
