import SwiftUI

struct ProjectForm: View {
  let board: Board
  let action: ProjectAction
  let selected: (String) -> Void
  @Environment(\.dismiss) var dismiss
  @State private var title = ""
  @State private var chosen = ""
  @State private var folder: String?
  @State private var picking = false
  @State private var templates: [Template]?
  @State private var loadError: String?
  @State private var saveError: String?
  @State private var saving = false
  struct Template: Decodable, Identifiable { let id, name: String }
  struct Catalog: Decodable { let templates: [Template] }
  struct Result: Decodable { let id: String }
  var creating: Bool { action == .create }
  var root: String { board.snapshot?.mobile?.root ?? "" }
  var body: some View {
    NavigationStack {
      Form {
        if root.isEmpty {
          Section {
            Text(tr("请在电脑的「设置 → iPhone 连接」中为这台手机选择项目目录。"))
            Button(tr("重新读取")) { Task { await board.refresh() } }
          }
        } else {
          Section {
            if creating {
              TextField(tr("项目名称"), text: $title).textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            }
            Button {
              picking = true
            } label: {
              LabeledContent(
                creating ? tr("保存位置") : tr("项目目录"),
                value: folder.map { $0.isEmpty ? root : root + "/" + $0 } ?? tr("选择文件夹"))
            }.buttonStyle(.borderless)
          } footer: {
            if creating {
              Text(tr("项目名称只能以字母或数字开头，且仅支持字母、数字、连字符和下划线"))
            }
          }
          if creating {
            Section {
              Picker(tr("One CLI 模板"), selection: $chosen) {
                Text(tr("空工作区")).tag("")
                ForEach(templates ?? []) { item in Text(item.name).tag(item.id) }
              }
              if let loadError {
                RetryRow(message: loadError) { await load() }
              } else if templates == nil {
                Text(tr("正在读取模板…")).font(.footnote).foregroundStyle(.inkSecondary)
              }
            }
          }
          if let error = saveError ?? board.issue { Text(error).foregroundStyle(.danger) }
        }
      }.scrollContentBackground(.hidden).background(.canvas).navigationTitle(tr(action.rawValue))
        .navigationBarTitleDisplayMode(.inline)
        .disabled(saving)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(tr("取消")) { dismiss() }.disabled(saving)
          }
          ToolbarItem(placement: .confirmationAction) {
            Button(creating ? tr("创建") : tr("打开")) { save() }.disabled(
              saving || folder == nil || root.isEmpty || board.issue != nil
                || creating && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        .sheet(isPresented: $picking) {
          DirectoryPicker(api: board.api, root: root) { folder = $0 }
        }
        .interactiveDismissDisabled(saving)
        .task(id: root) {
          folder = creating ? "" : nil
          picking = false
          if creating && !root.isEmpty { await load() }
        }
    }
  }
  func load() async {
    do {
      let catalog: Catalog = try await board.api.read("/templates")
      templates = catalog.templates
      loadError = nil
    } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
  }
  func save() {
    guard let folder else { return }
    saving = true
    saveError = nil
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    Task {
      defer { saving = false }
      do {
        let request = ["title": trimmedTitle, "template": chosen, "path": folder]
        let result: Result = try await board.api.post(
          creating ? "/projects/create" : "/projects/open", body: request)
        selected(result.id)
      } catch { saveError = error.localizedDescription }
    }
  }
}
