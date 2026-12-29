import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

let maxUploadAttachments = 6
let maxUploadAttachmentBytes = 20 * 1024 * 1024
private let maxInlineImageBytes = 8 * 1024 * 1024

struct DraftAttachment: Identifiable, Sendable {
  let id = UUID()
  let name: String
  let mime: String
  let data: Data
  let isImage: Bool
  let preview: UIImage?

  var size: Int { data.count }
  var formattedSize: String { formatByteCount(size) }
  var fileMark: String { fileMarkForName(name) }
}

func encodeDraftUploads(_ items: [DraftAttachment]) async -> [FileUpload] {
  guard !items.isEmpty else { return [] }
  return await Task.detached(priority: .userInitiated) {
    items.map { FileUpload(name: $0.name, mime: $0.mime, data: $0.data.base64EncodedString()) }
  }.value
}

struct MentionAttachmentItem: Identifiable, Hashable {
  let id: String
  let name: String
  let isImage: Bool
}

private func detectSupportedImageMime(_ data: Data) -> (mime: String, ext: String)? {
  let bytes = [UInt8](data.prefix(12))
  if bytes.count >= 8, bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47 {
    return ("image/png", "png")
  }
  if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
    return ("image/jpeg", "jpg")
  }
  if bytes.count >= 6, bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
    return ("image/gif", "gif")
  }
  if bytes.count >= 12,
    bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
    bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50
  {
    return ("image/webp", "webp")
  }
  return nil
}

private func decodeDownsampled(_ data: Data, maxPixelSize: Int) -> UIImage? {
  let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
  guard let source = CGImageSourceCreateWithData(data as CFData, options as CFDictionary) else {
    return UIImage(data: data)
  }
  let thumbOptions: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceShouldCacheImmediately: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
  ]
  if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) {
    return UIImage(cgImage: cgImage)
  }
  return UIImage(data: data)
}

private func normalizePickedPhoto(_ raw: Data, index: Int) -> DraftAttachment? {
  if let supported = detectSupportedImageMime(raw), raw.count <= maxInlineImageBytes,
    let thumb = decodeDownsampled(raw, maxPixelSize: 168)
  {
    return DraftAttachment(
      name: "photo-\(index).\(supported.ext)",
      mime: supported.mime,
      data: raw,
      isImage: true,
      preview: thumb
    )
  }
  guard let scaled = decodeDownsampled(raw, maxPixelSize: 2048) else { return nil }
  for quality in [CGFloat(0.85), CGFloat(0.7), CGFloat(0.5)] {
    if let jpeg = scaled.jpegData(compressionQuality: quality), jpeg.count <= maxInlineImageBytes,
      let thumb = decodeDownsampled(jpeg, maxPixelSize: 168)
    {
      return DraftAttachment(
        name: "photo-\(index).jpg",
        mime: "image/jpeg",
        data: jpeg,
        isImage: true,
        preview: thumb
      )
    }
  }
  return nil
}

private enum ImportAttachmentError: Error {
  case empty
  case tooLarge
}

private func loadImportedAttachmentOffMain(from url: URL) throws -> DraftAttachment {
  let accessed = url.startAccessingSecurityScopedResource()
  defer { if accessed { url.stopAccessingSecurityScopedResource() } }
  if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
    let fileSize = values.fileSize
  {
    if fileSize == 0 { throw ImportAttachmentError.empty }
    if fileSize > maxUploadAttachmentBytes { throw ImportAttachmentError.tooLarge }
  }
  let raw = try Data(contentsOf: url)
  if raw.isEmpty { throw ImportAttachmentError.empty }
  if raw.count > maxUploadAttachmentBytes { throw ImportAttachmentError.tooLarge }
  let name = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
  if let supported = detectSupportedImageMime(raw),
    let thumb = decodeDownsampled(raw, maxPixelSize: 168)
  {
    return DraftAttachment(
      name: name, mime: supported.mime, data: raw, isImage: true, preview: thumb)
  }
  let ext = url.pathExtension
  let mime =
    (!ext.isEmpty ? UTType(filenameExtension: ext)?.preferredMIMEType : nil)
    ?? "application/octet-stream"
  return DraftAttachment(name: name, mime: mime, data: raw, isImage: false, preview: nil)
}

@MainActor @Observable final class AttachmentDrafts {
  var items: [DraftAttachment] = []
  var error: String?
  var pickingPhotos = false
  var pickingFiles = false
  var pickedPhotos: [PhotosPickerItem] = []
  private var nextPhotoIndex = 1

  func remove(_ id: UUID) {
    items.removeAll { $0.id == id }
    error = nil
  }

  func remove(ids: Set<UUID>) {
    items.removeAll { ids.contains($0.id) }
    error = nil
  }

  func loadPhotos(_ selection: [PhotosPickerItem], existingCount: Int) async {
    error = nil
    for item in selection {
      if existingCount + items.count >= maxUploadAttachments {
        error = tr("最多上传 6 个附件")
        break
      }
      let photoNumber = nextPhotoIndex
      nextPhotoIndex += 1
      guard let raw = try? await item.loadTransferable(type: Data.self) else {
        error = tr("文件数据无效，请重新选择")
        continue
      }
      let attachment = await Task.detached(priority: .userInitiated) {
        normalizePickedPhoto(raw, index: photoNumber)
      }.value
      guard let attachment else {
        error = tr("文件数据无效，请重新选择")
        continue
      }
      items.append(attachment)
    }
  }

  func importFiles(_ result: Result<[URL], Error>, existingCount: Int) async {
    error = nil
    switch result {
    case .failure(let err):
      error = err.localizedDescription
    case .success(let urls):
      for url in urls {
        if existingCount + items.count >= maxUploadAttachments {
          error = tr("最多上传 6 个附件")
          break
        }
        do {
          let item = try await Task.detached(priority: .userInitiated) {
            try loadImportedAttachmentOffMain(from: url)
          }.value
          items.append(item)
        } catch ImportAttachmentError.empty {
          error = tr("文件为空，请重新选择")
        } catch ImportAttachmentError.tooLarge {
          error = tr("单个文件不能超过 20 MB")
        } catch {
          self.error = error.localizedDescription
        }
      }
    }
  }
}

extension View {
  func attachmentPickers(_ drafts: AttachmentDrafts, existingCount: Int) -> some View {
    modifier(AttachmentPickersModifier(drafts: drafts, existingCount: existingCount))
  }
}

private struct AttachmentPickersModifier: ViewModifier {
  @Bindable var drafts: AttachmentDrafts
  let existingCount: Int

  func body(content: Content) -> some View {
    content
      .photosPicker(
        isPresented: $drafts.pickingPhotos,
        selection: $drafts.pickedPhotos,
        maxSelectionCount: max(1, maxUploadAttachments - existingCount - drafts.items.count),
        matching: .images
      )
      .onChange(of: drafts.pickedPhotos) { _, selection in
        guard !selection.isEmpty else { return }
        drafts.pickedPhotos = []
        Task { await drafts.loadPhotos(selection, existingCount: existingCount) }
      }
      .fileImporter(
        isPresented: $drafts.pickingFiles,
        allowedContentTypes: [.item],
        allowsMultipleSelection: true
      ) { result in
        Task { await drafts.importFiles(result, existingCount: existingCount) }
      }
  }
}

// MARK: - @ Mention Helpers

struct ActiveMentionMatch: Equatable {
  let startOffset: Int
  let query: String
}

func activeMentionMatch(in text: String) -> ActiveMentionMatch? {
  guard let atIndex = text.lastIndex(of: "@") else { return nil }
  if atIndex > text.startIndex {
    let before = text[text.index(before: atIndex)]
    if !before.isWhitespace { return nil }
  }
  let afterStart = text.index(after: atIndex)
  let tail = text[afterStart...]
  if tail.contains(where: { $0.isWhitespace }) { return nil }
  let offset = text.distance(from: text.startIndex, to: atIndex)
  return ActiveMentionMatch(startOffset: offset, query: String(tail))
}

func formatMentionToken(_ path: String) -> String {
  path.contains(where: \.isWhitespace) ? "@\"\(path)\"" : "@\(path)"
}

func insertMentionTrigger(into text: inout String) {
  if activeMentionMatch(in: text) != nil { return }
  if !text.isEmpty, let last = text.last, !last.isWhitespace {
    text.append(" ")
  }
  text.append("@")
}

func applyMention(_ path: String, to text: inout String) {
  let token = formatMentionToken(path) + " "
  if let match = activeMentionMatch(in: text),
    let idx = text.index(text.startIndex, offsetBy: match.startOffset, limitedBy: text.endIndex)
  {
    text.replaceSubrange(idx..<text.endIndex, with: token)
    return
  }
  if !text.isEmpty, let last = text.last, !last.isWhitespace {
    text.append(" ")
  }
  text.append(token)
}

private func isMentionSubsequence(_ needle: String, _ haystack: String) -> Bool {
  guard !needle.isEmpty else { return true }
  var idx = needle.startIndex
  for ch in haystack {
    if ch == needle[idx] {
      idx = needle.index(after: idx)
      if idx == needle.endIndex { return true }
    }
  }
  return false
}

struct MentionSuggestBar: View {
  let api: API
  let projectId: String
  let cwd: String
  let query: String
  let attachments: [MentionAttachmentItem]
  var inForm = false
  let onSelect: (String) -> Void
  let onDismiss: () -> Void

  @State private var workspaceItems: [WorkspaceFile] = []
  @Environment(\.verticalSizeClass) private var verticalSize
  @State private var loading = false
  @State private var failed = false

  private var matchingAttachments: [MentionAttachmentItem] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var seen = Set<String>()
    return attachments.filter { item in
      guard seen.insert(item.name).inserted else { return false }
      if q.isEmpty { return true }
      let lower = item.name.lowercased()
      return lower.contains(q) || isMentionSubsequence(q, lower)
    }
  }

  var body: some View {
    let attItems = matchingAttachments
    let visibleWorkspace = inForm ? Array(workspaceItems.prefix(6)) : workspaceItems
    let hasAny = !attItems.isEmpty || !visibleWorkspace.isEmpty
    VStack(alignment: .leading, spacing: 0) {
      if loading && !hasAny {
        HStack(spacing: Deernova.space2) {
          ProgressView().controlSize(.mini)
          Text(tr("正在搜索")).font(.footnote).foregroundStyle(.inkTertiary)
        }
        .padding(.horizontal, Deernova.space3)
        .padding(.vertical, Deernova.space2)
      } else if !hasAny {
        HStack {
          Text(failed ? tr("搜索文件失败") : tr("没有匹配的文件"))
            .font(.footnote).foregroundStyle(failed ? .danger : .inkTertiary)
          Spacer(minLength: 0)
          Button {
            onDismiss()
          } label: {
            Image(systemName: "xmark").font(.caption).foregroundStyle(.inkTertiary)
              .frame(width: 28, height: 28).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(tr("关闭"))
        }
        .padding(.horizontal, Deernova.space3)
        .padding(.vertical, Deernova.space1)
      } else if inForm {
        suggestionsContent(attItems: attItems, workspaceItems: visibleWorkspace)
      } else {
        ScrollView {
          suggestionsContent(attItems: attItems, workspaceItems: visibleWorkspace)
        }
        .frame(maxHeight: 220)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.menuRadius))
    .overlay {
      RoundedRectangle(cornerRadius: Deernova.menuRadius)
        .strokeBorder(.line, lineWidth: Deernova.strokeLine)
        .allowsHitTesting(false)
    }
    .shadow(color: inForm ? .clear : .black.opacity(0.08), radius: 10, y: 4)
    .task(id: "\(projectId)|\(cwd)|\(query)") {
      loading = true
      failed = false
      if !query.isEmpty {
        try? await Task.sleep(for: .milliseconds(180))
        if Task.isCancelled { return }
      }
      var params = ["project": projectId, "q": query]
      if !cwd.isEmpty { params["cwd"] = cwd }
      do {
        let res: WorkspaceFileSearch = try await api.get("/projects/files", query: params)
        if !Task.isCancelled {
          workspaceItems = res.items
          failed = false
          loading = false
        }
      } catch {
        if !Task.isCancelled {
          workspaceItems = []
          failed = true
          loading = false
        }
      }
    }
  }

  @ViewBuilder private func suggestionsContent(
    attItems: [MentionAttachmentItem], workspaceItems: [WorkspaceFile]
  ) -> some View {
    LazyVStack(alignment: .leading, spacing: 0) {
      if !attItems.isEmpty {
        if inForm || verticalSize != .compact {
          Text(tr("已上传附件"))
            .font(.caption).foregroundStyle(.inkTertiary)
            .padding(.horizontal, Deernova.space3)
            .padding(.top, Deernova.space2)
            .padding(.bottom, Deernova.space1)
        }
        ForEach(attItems) { item in
          Button {
            onSelect(item.name)
          } label: {
            HStack(spacing: Deernova.space2) {
              if item.isImage {
                Image(systemName: "photo").font(.footnote).foregroundStyle(.inkSecondary)
                  .frame(minWidth: Deernova.iconSizeMd)
              } else {
                Mark(fileMarkForName(item.name), size: Deernova.iconSizeMd)
                  .foregroundStyle(.inkSecondary)
              }
              Text(item.name).font(.subheadline).foregroundStyle(.ink).lineLimit(1)
                .truncationMode(.middle)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, Deernova.space3)
            .frame(minHeight: 38)
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
        }
      }
      if !workspaceItems.isEmpty {
        if !attItems.isEmpty {
          Divider().padding(.horizontal, Deernova.space3)
          Text(tr("当前工作区"))
            .font(.caption).foregroundStyle(.inkTertiary)
            .padding(.horizontal, Deernova.space3)
            .padding(.top, Deernova.space2)
            .padding(.bottom, Deernova.space1)
        }
        ForEach(workspaceItems) { item in
          Button {
            onSelect(item.path)
          } label: {
            HStack(spacing: Deernova.space2) {
              if item.folder {
                Image(systemName: "folder").font(.footnote).foregroundStyle(.inkSecondary)
                  .frame(minWidth: Deernova.iconSizeMd)
              } else {
                Mark(item.fileMark, size: Deernova.iconSizeMd)
                  .foregroundStyle(.inkSecondary)
              }
              Text(item.name).font(.subheadline).foregroundStyle(.ink).lineLimit(1)
              Spacer(minLength: Deernova.space2)
              if !item.dir.isEmpty {
                Text(item.dir).font(.caption).foregroundStyle(.inkTertiary)
                  .lineLimit(1).truncationMode(.head)
              }
            }
            .padding(.horizontal, Deernova.space3)
            .frame(minHeight: 38)
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
        }
      }
    }
    .padding(.vertical, Deernova.space1)
  }
}

// MARK: - Attachment Strips (Draft & Saved)

@MainActor private let sharedThumbCache: NSCache<NSString, UIImage> = {
  let cache = NSCache<NSString, UIImage>()
  cache.countLimit = 120
  return cache
}()

private struct SavedImagePreviewItem: Identifiable {
  let id: String
  let name: String
}

private struct SavedFileShareItem: Identifiable {
  let id = UUID()
  let url: URL
  let tempDir: URL
}

private struct ShareSheet: UIViewControllerRepresentable {
  let url: URL
  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: [url], applicationActivities: nil)
  }
  func updateUIViewController(_ vc: UIActivityViewController, context: Context) {}
}

private struct SavedImageThumb: View {
  let api: API
  let item: Attachment
  let size: CGFloat
  let onTap: (() -> Void)?
  @State private var image: UIImage?
  @State private var failed = false
  @State private var attempt = 0

  var body: some View {
    Group {
      if let onTap {
        Button {
          if failed {
            failed = false
            attempt += 1
          } else if image != nil {
            onTap()
          }
        } label: {
          thumbContent
        }
        .buttonStyle(.plain)
        .disabled(image == nil && !failed)
      } else {
        thumbContent
      }
    }
    .task(id: "\(item.id)-\(attempt)") {
      let key = item.id as NSString
      if let cached = sharedThumbCache.object(forKey: key) {
        image = cached
        failed = false
        return
      }
      do {
        let data = try await api.getData("/attachments", query: ["id": item.id])
        let thumb = await Task.detached(priority: .userInitiated) {
          decodeDownsampled(data, maxPixelSize: 168)
        }.value
        if let thumb {
          sharedThumbCache.setObject(thumb, forKey: key)
          image = thumb
          failed = false
        } else {
          failed = true
        }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }

  private var thumbContent: some View {
    Group {
      if let image {
        Image(uiImage: image).resizable().scaledToFill()
      } else if failed {
        Image(systemName: "arrow.clockwise").foregroundStyle(.inkTertiary)
      } else {
        Image(systemName: "photo").foregroundStyle(.inkTertiary)
      }
    }
    .frame(width: size, height: size)
    .background(.surfaceSunken)
    .clipShape(RoundedRectangle(cornerRadius: Deernova.radiusSm))
    .overlay {
      RoundedRectangle(cornerRadius: Deernova.radiusSm).strokeBorder(.line, lineWidth: 1)
    }
  }
}

private struct SavedImageFullView: View {
  let api: API
  let item: SavedImagePreviewItem
  @State private var image: UIImage?
  @State private var failed = false

  var body: some View {
    Group {
      if let image {
        Image(uiImage: image).resizable().scaledToFit()
          .padding(Deernova.space4)
      } else if failed {
        Text(tr("预览加载失败")).font(.footnote).foregroundStyle(.inkSecondary)
      } else {
        ProgressView()
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(.canvas)
    .task(id: item.id) {
      do {
        let data = try await api.getData("/attachments", query: ["id": item.id])
        let decoded = await Task.detached(priority: .userInitiated) {
          decodeDownsampled(data, maxPixelSize: 2048)
        }.value
        if let decoded {
          image = decoded
        } else {
          failed = true
        }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }
}

private struct AttachmentLabel: View {
  let mark: String
  let name: String
  let size: String
  var downloading = false
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    HStack(spacing: Deernova.gapInline) {
      if downloading {
        ProgressView().controlSize(.mini)
      } else {
        Mark(mark, size: Deernova.iconSizeMd).foregroundStyle(.inkSecondary)
      }
      Text(name).font(.caption).foregroundStyle(.ink)
        .lineLimit(1).truncationMode(.middle)
      if !typeSize.isAccessibilitySize {
        Text(size).font(.caption2).monospacedDigit().foregroundStyle(.inkTertiary)
          .fixedSize()
      }
    }
    .frame(minHeight: typeSize.isAccessibilitySize ? Deernova.hitMin : Deernova.buttonHeightSm)
    .contentShape(.rect)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(Text(name))
    .accessibilityValue(Text(size))
  }
}

struct SavedAttachmentStrip: View {
  let api: API
  let items: [Attachment]
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var previewImage: SavedImagePreviewItem?
  @State private var shareFile: SavedFileShareItem?
  @State private var pendingCleanupDir: URL?
  @State private var downloadingId: String?
  @State private var downloadError: String?

  var body: some View {
    if !items.isEmpty {
      VStack(alignment: .leading, spacing: Deernova.space1) {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: Deernova.space2) {
            ForEach(items) { att in
              if att.isImage {
                SavedImageThumb(api: api, item: att, size: 56) {
                  previewImage = SavedImagePreviewItem(id: att.id, name: att.displayName)
                }
              } else {
                Button {
                  openFile(att)
                } label: {
                  AttachmentLabel(
                    mark: att.fileMark, name: att.displayName, size: att.formattedSize,
                    downloading: downloadingId == att.id
                  )
                  .padding(.horizontal, Deernova.space2)
                  .frame(maxWidth: typeSize.isAccessibilitySize ? 280 : 220)
                  .background(.surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.radiusSm))
                }
                .buttonStyle(.plain)
                .disabled(downloadingId != nil)
              }
            }
          }
        }
        if let downloadError {
          Text(downloadError).font(.caption).foregroundStyle(.danger)
        }
      }
      .sheet(item: $previewImage) { item in
        NavigationStack {
          SavedImageFullView(api: api, item: item)
            .navigationTitle(item.name).navigationBarTitleDisplayMode(.inline)
            .toolbar {
              ToolbarItem(placement: .confirmationAction) {
                Button(tr("关闭")) { previewImage = nil }
              }
            }
        }
      }
      .sheet(
        item: $shareFile,
        onDismiss: {
          if let dir = pendingCleanupDir {
            pendingCleanupDir = nil
            try? FileManager.default.removeItem(at: dir)
          }
        }
      ) { item in
        ShareSheet(url: item.url)
      }
    }
  }

  private func openFile(_ att: Attachment) {
    downloadError = nil
    downloadingId = att.id
    Task {
      defer { downloadingId = nil }
      do {
        let data = try await api.getData(
          "/attachments",
          query: ["id": att.id, "name": att.displayName, "download": "1"])
        let safeName = (att.displayName as NSString).lastPathComponent
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
          "one-ide-share-\(UUID().uuidString)", isDirectory: true)
        let tempURL = tempDir.appendingPathComponent(safeName.isEmpty ? att.id : safeName)
        try await Task.detached(priority: .userInitiated) {
          try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
          try data.write(to: tempURL, options: .atomic)
        }.value
        if let prev = pendingCleanupDir {
          try? FileManager.default.removeItem(at: prev)
        }
        pendingCleanupDir = tempDir
        shareFile = SavedFileShareItem(url: tempURL, tempDir: tempDir)
      } catch {
        if !Task.isCancelled { downloadError = tr("下载附件失败") }
      }
    }
  }
}

struct DraftAttachmentStrip: View {
  let api: API?
  let existing: [Attachment]
  let drafts: [DraftAttachment]
  let onRemoveExisting: ((String) -> Void)?
  let onRemoveDraft: (UUID) -> Void
  var thumbnailSize: CGFloat = 52
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var fileInfo: FileInfo?

  private struct FileInfo: Identifiable {
    let id = UUID()
    let name: String
    let size: String
  }

  var body: some View {
    if !existing.isEmpty || !drafts.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: Deernova.space2) {
          ForEach(existing) { att in
            if att.isImage, let api {
              ZStack(alignment: .topTrailing) {
                SavedImageThumb(api: api, item: att, size: 52, onTap: nil)
                if let onRemoveExisting {
                  removeThumbButton(label: tr("移除 %@", att.displayName)) {
                    onRemoveExisting(att.id)
                  }
                }
              }
              .padding(.top, 5).padding(.trailing, 5)
            } else {
              fileChip(
                mark: att.fileMark, name: att.displayName, size: att.formattedSize,
                onRemove: onRemoveExisting.map { fn in { fn(att.id) } }
              )
            }
          }
          ForEach(drafts) { item in
            if item.isImage, let preview = item.preview {
              ZStack(alignment: .topTrailing) {
                Image(uiImage: preview)
                  .resizable().scaledToFill()
                  .frame(width: thumbnailSize, height: thumbnailSize)
                  .clipShape(RoundedRectangle(cornerRadius: Deernova.radiusSm))
                  .overlay {
                    RoundedRectangle(cornerRadius: Deernova.radiusSm)
                      .strokeBorder(.line, lineWidth: 1)
                  }
                removeThumbButton(label: tr("移除 %@", item.name)) {
                  onRemoveDraft(item.id)
                }
              }
              .padding(.top, 5).padding(.trailing, 5)
            } else {
              fileChip(
                mark: item.fileMark, name: item.name, size: item.formattedSize,
                onRemove: { onRemoveDraft(item.id) }
              )
            }
          }
        }
        .padding(.horizontal, Deernova.space1)
      }
      .sheet(item: $fileInfo) { file in
        GoalDetailReader(title: tr("附件")) {
          VStack(alignment: .leading, spacing: Deernova.space2) {
            Text(file.name).font(.callout).foregroundStyle(.ink)
            Text(file.size).font(.footnote).monospacedDigit().foregroundStyle(.inkSecondary)
          }
        }
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
      }
    }
  }

  private func removeThumbButton(label: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: "xmark")
        .font(.caption2.weight(.bold))
        .dynamicTypeSize(...DynamicTypeSize.large)
        .foregroundStyle(.onAccent)
        .frame(width: 18, height: 18)
        .background(.ink, in: Circle())
    }
    .buttonStyle(.plain)
    .offset(x: 5, y: -5)
    .accessibilityLabel(label)
  }

  private func fileChip(
    mark: String, name: String, size: String, onRemove: (() -> Void)?
  ) -> some View {
    let controlSize = typeSize.isAccessibilitySize ? Deernova.hitMin : 24
    return HStack(spacing: Deernova.gapInline) {
      Button {
        fileInfo = FileInfo(name: name, size: size)
      } label: {
        AttachmentLabel(mark: mark, name: name, size: size)
      }
      .buttonStyle(.plain)
      .accessibilityHint(tr("展开全文"))
      if let onRemove {
        Button(action: onRemove) {
          Image(systemName: "xmark")
            .font(.caption2.weight(.semibold))
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(.inkTertiary)
            .frame(width: controlSize, height: controlSize)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(tr("移除 %@", name))
      }
    }
    .padding(.leading, Deernova.space2)
    .padding(.trailing, onRemove == nil ? Deernova.space2 : Deernova.space1)
    .frame(maxWidth: typeSize.isAccessibilitySize ? 280 : 220)
    .background(.surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.radiusSm))
  }
}
