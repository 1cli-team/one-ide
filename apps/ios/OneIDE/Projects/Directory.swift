import SwiftUI
import UIKit

func joinPath(_ root: String, _ relative: String) -> String {
  guard !relative.isEmpty else { return root }
  let isWindows = root.contains("\\") && !root.contains("/")
  let sep = isWindows ? "\\" : "/"
  let local = isWindows ? relative.replacingOccurrences(of: "/", with: "\\") : relative
  return root.hasSuffix(sep) ? root + local : root + sep + local
}

struct FileItem: Decodable, Identifiable {
  let name: String
  let folder: Bool
  let link: Bool
  var id: String { name }
  var mark: String { fileMarkForName(name) }
}

struct Directory: View {
  let api: API
  let project: Project?
  let root: String
  let relative: String
  var choose: ((String) -> Void)?
  @State private var entries: [FileItem]?
  @State private var error: String?
  @State private var creatingFolder = false
  @State private var newFolderName = ""
  @State private var creating = false
  @State private var createError: String?
  private struct CreatedFolder: Decodable { let name, path: String }
  var title: String {
    relative.isEmpty
      ? (root as NSString).lastPathComponent : (relative as NSString).lastPathComponent
  }
  var body: some View {
    List {
      if choose != nil {
        Section {
          Text(joinPath(root, relative)).font(.footnote).foregroundStyle(
            .inkSecondary
          ).textSelection(.enabled)
        }
      }
      if let createError {
        Section {
          Text(createError).font(.footnote).foregroundStyle(.danger)
        }
      }
      if let error {
        RetryRow(message: error) { await refresh() }
      } else if let entries {
        if entries.isEmpty {
          Text(choose == nil ? tr("空目录") : tr("没有子目录")).foregroundStyle(.inkSecondary)
        }
        ForEach(entries) { item in
          let nextRelative = relative.isEmpty ? item.name : relative + "/" + item.name
          let fullPath = joinPath(root, nextRelative)
          Group {
            if item.folder && !item.link {
              NavigationLink {
                Directory(
                  api: api, project: project, root: root,
                  relative: nextRelative, choose: choose)
              } label: {
                FileLabel(item: item)
              }
            } else if choose == nil, let project, !item.link {
              NavigationLink {
                FilePreviewView(api: api, project: project, relativePath: nextRelative)
              } label: {
                FileLabel(item: item)
              }
            } else {
              FileLabel(item: item)
            }
          }
          .filePathContextMenu(
            enabled: choose == nil, fullPath: fullPath, relativePath: nextRelative)
        }.workRow()
      } else {
        LoadingRows()
      }
    }.workspaceList().navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button {
            newFolderName = ""
            createError = nil
            creatingFolder = true
          } label: {
            Image(systemName: "folder.badge.plus")
          }
          .accessibilityLabel(tr("新建文件夹"))
          .disabled(entries == nil || error != nil || creating)
          if let choose {
            Button(tr("选择此目录")) { choose(relative) }
              .disabled(entries == nil || error != nil || creating)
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
      .refreshable { await refresh() }.task { await refresh() }
  }
  func createFolder() {
    let trimmed = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    creating = true
    createError = nil
    Task {
      defer { creating = false }
      do {
        var body: [String: String] = ["path": relative, "name": trimmed]
        if let project {
          body["project"] = project.id
        } else {
          body["expectedRoot"] = root
        }
        let _: CreatedFolder = try await api.post("/projects/folders/create", body: body)
        await refresh()
      } catch {
        if !Task.isCancelled { createError = error.localizedDescription }
      }
    }
  }
  func refresh() async {
    do {
      if let project {
        let rows: [FileItem] = try await api.get(
          "/projects/tree", query: ["project": project.id, "path": relative])
        entries = choose == nil ? rows : rows.filter { $0.folder && !$0.link }
      } else {
        let names: [String] = try await api.get(
          "/projects/folders", query: ["path": relative, "expectedRoot": root])
        entries = names.map { FileItem(name: $0, folder: true, link: false) }
      }
      error = nil
    } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
  }
}

extension View {
  @ViewBuilder func filePathContextMenu(
    enabled: Bool = true, fullPath: String, relativePath: String
  ) -> some View {
    if enabled {
      contextMenu {
        Button {
          UIPasteboard.general.string = fullPath
        } label: {
          Label(tr("复制路径"), systemImage: "doc.on.doc")
        }
        if !relativePath.isEmpty {
          Button {
            UIPasteboard.general.string = relativePath
          } label: {
            Label(tr("复制相对路径"), systemImage: "link")
          }
        }
      }
    } else {
      self
    }
  }
}

struct FileLabel: View {
  let item: FileItem
  var body: some View {
    HStack(spacing: Deernova.space2) {
      Group {
        if item.link {
          Image(systemName: "link").font(.body)
        } else if item.folder {
          Image(systemName: "folder").font(.body)
        } else {
          Mark(item.mark, size: Deernova.iconSizeMd)
        }
      }
      .frame(width: Deernova.iconSizeMd, height: Deernova.iconSizeMd)
      .foregroundStyle(.inkSecondary)
      .accessibilityHidden(true)
      Text(item.name).lineLimit(1).truncationMode(.middle)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .contentShape(.rect)
    .accessibilityElement(children: .combine)
  }
}

struct DirectoryPicker: View {
  let api: API
  let root: String
  var project: Project?
  let select: (String) -> Void
  @Environment(\.dismiss) var dismiss
  var body: some View {
    NavigationStack {
      Directory(api: api, project: project, root: root, relative: "") { value in
        select(value)
        dismiss()
      }
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button(tr("取消")) { dismiss() } } }
    }
  }
}
