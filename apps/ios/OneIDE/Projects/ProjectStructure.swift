import SwiftUI

struct ProjectStructure: View {
  let board: Board
  let project: Project
  let allowed: Bool
  @State private var files: [FileItem]?
  @State private var fileError: String?
  @State private var creatingFolder = false
  @State private var newFolderName = ""
  @State private var creating = false
  @State private var createError: String?
  @State private var terminal = Commands()
  @State private var log: Command?
  @Environment(\.scenePhase) private var phase
  private struct CreatedFolder: Decodable { let name, path: String }
  var body: some View {
    List {
      if allowed {
        if let error = terminal.pollError {
          RetryRow(message: error) { await terminal.poll(board.api, project.id) }
        }
        if let issue = terminal.issue {
          Section("One CLI") { RetryRow(message: issue) { await loadCommands() } }
        }
        if let tasks = terminal.tasks {
          Section {
            if tasks.isEmpty { Text(tr("工作区尚未配置命令")).foregroundStyle(.inkSecondary) }
            if let quick = terminal.shortcut { commandRow(quick).workRow() }
            ForEach(terminal.groups, id: \.self) { module in
              DisclosureGroup(module.isEmpty ? tr("工作区") : module) {
                ForEach(tasks.filter { $0.module == module && $0.id != terminal.shortcut?.id }) {
                  t in commandRow(t)
                }
              }
            }
          } header: {
            Text("One CLI")
          }
        }
        let old = terminal.removed
        if !old.isEmpty { Section(tr("最近运行")) { ForEach(old) { task in commandRow(task) } } }
      } else if files?.contains(where: { $0.name == "one.manifest.toml" }) == true {
        Section("One CLI") {
          Text(tr("运行命令需在电脑端「手机连接」中授权。")).font(.footnote).foregroundStyle(.inkSecondary)
        }
      }
      Section {
        if let createError {
          Text(createError).font(.footnote).foregroundStyle(.danger)
        }
        if let fileError {
          RetryRow(message: fileError) { await loadFiles() }
        } else if let files {
          if files.isEmpty { Text(tr("空目录")).foregroundStyle(.inkSecondary) }
          ForEach(files) { item in
            let fullPath = joinPath(project.path, item.name)
            Group {
              if item.folder && !item.link {
                NavigationLink {
                  Directory(
                    api: board.api, project: project, root: project.path, relative: item.name)
                } label: {
                  FileLabel(item: item)
                }
              } else {
                FileLabel(item: item)
              }
            }
            .filePathContextMenu(fullPath: fullPath, relativePath: item.name)
          }.workRow()
        } else {
          LoadingRows()
        }
      } header: {
        HStack {
          Text(tr("项目目录"))
          Spacer(minLength: 0)
          Button {
            newFolderName = ""
            createError = nil
            creatingFolder = true
          } label: {
            Image(systemName: "folder.badge.plus").font(.footnote)
              .foregroundStyle(.inkSecondary)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(tr("新建文件夹"))
          .disabled(files == nil || fileError != nil || creating)
        }
      }
    }.workspaceList()
      .task(id: allowed) {
        if !allowed {
          terminal = Commands()
          log = nil
        }
        await loadFiles()
        if allowed { await loadCommands() }
      }
      .refreshable {
        await loadFiles()
        if allowed { await loadCommands() }
        await board.refresh()
      }
      .task(id: phase == .active && allowed) {
        guard phase == .active && allowed else { return }
        while !Task.isCancelled {
          await terminal.poll(board.api, project.id)
          let active = terminal.runs.values.contains(where: \.active)
          do { try await Task.sleep(for: .seconds(active ? 1 : 5)) } catch { return }
        }
      }
      .sheet(item: $log) { cmd in
        NavigationStack {
          CommandLog(command: cmd, terminal: terminal, board: board, project: project)
            .toolbar {
              ToolbarItem(placement: .confirmationAction) { Button(tr("关闭")) { log = nil } }
            }
        }
      }
      .alert(tr("新建文件夹"), isPresented: $creatingFolder) {
        TextField(tr("文件夹名称"), text: $newFolderName)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
        Button(tr("取消"), role: .cancel) {}
        Button(tr("创建")) { createFolder() }
      }
  }
  func createFolder() {
    let trimmed = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    creating = true
    createError = nil
    Task {
      defer { creating = false }
      do {
        let _: CreatedFolder = try await board.api.post(
          "/projects/folders/create", body: ["project": project.id, "path": "", "name": trimmed])
        await loadFiles()
      } catch {
        if !Task.isCancelled { createError = error.localizedDescription }
      }
    }
  }
  func loadCommands() async { await terminal.load(board.api, project.id) }
  func loadFiles() async {
    do {
      let list: [FileItem] = try await board.api.get(
        "/projects/tree", query: ["project": project.id, "path": ""])
      if !Task.isCancelled {
        files = list
        fileError = nil
      }
    } catch { if !Task.isCancelled { fileError = error.localizedDescription } }
  }
  func commandRow(_ command: Command) -> some View {
    let run = terminal.runs[command.id]
    return HStack(spacing: Deernova.space2) {
      Button {
        log = command
      } label: {
        HStack {
          Image(systemName: "apple.terminal").font(.body).foregroundStyle(.inkSecondary)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: Deernova.space1) {
            Text(command.title).font(.subheadline.monospaced()).lineLimit(1).truncationMode(.middle)
            if let run {
              Text(run.label).font(.footnote).foregroundStyle(run.failed ? .danger : .inkSecondary)
            } else if command.interactive {
              Text(tr("需要终端")).font(.footnote).foregroundStyle(.inkSecondary)
            }
          }
          Spacer()
        }.contentShape(Rectangle())
      }.buttonStyle(.plain)
      if run?.active == true || (!command.interactive && terminal.has(command)) {
        Button(run?.active == true ? tr("停止") : tr("运行")) {
          log = command
          Task {
            await terminal.perform(
              command, stop: run?.active == true, board: board, project: project.id)
          }
        }.buttonStyle(.borderless).disabled(
          terminal.pending.contains(command.id) || run?.status == "stopping")
      }
    }.frame(minHeight: Deernova.hitMin)
  }
}
