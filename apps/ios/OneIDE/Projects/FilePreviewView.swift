import AVFoundation
import AVKit
import PDFKit
import SwiftUI
import UIKit

private let maxInlineTextBytes = 1_500_000
private let playbackRates: [Float] = [0.75, 1, 1.25, 1.5, 2]

private func formatClock(_ seconds: Double) -> String {
  guard seconds.isFinite && seconds >= 0 else { return "00:00" }
  let total = Int(seconds)
  let h = total / 3600
  let m = (total % 3600) / 60
  let s = total % 60
  if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
  return String(format: "%02d:%02d", m, s)
}

struct FilePreviewView: View {
  let api: API
  let project: Project
  let relativePath: String
  var artifact: GoalArtifact?

  @State private var meta: ProjectFileMeta?
  @State private var localURL: URL?
  @State private var textContent: String?
  @State private var imageContent: UIImage?
  @State private var loading = true
  @State private var error: String?
  @State private var markdownSource = false
  @State private var copied = false

  private var fileName: String { (relativePath as NSString).lastPathComponent }
  private var displayTitle: String {
    let t = artifact?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return t.isEmpty ? fileName : t
  }

  var body: some View {
    Group {
      if loading {
        VStack(spacing: Deernova.space3) {
          ProgressView()
          Text(tr("正在加载文件…")).font(.footnote).foregroundStyle(.inkSecondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let error {
        ContentUnavailableView {
          Label(tr("加载失败"), systemImage: "exclamationmark.triangle")
            .foregroundStyle(.inkSecondary)
        } description: {
          Text(error)
        } actions: {
          Button(tr("重试")) { Task { await load() } }
            .buttonStyle(.bordered)
        }
      } else if let meta {
        contentView(for: meta)
      }
    }
    .background(.canvas)
    .navigationTitle(displayTitle)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItemGroup(placement: .topBarTrailing) {
        if let textContent, !textContent.isEmpty {
          Button {
            UIPasteboard.general.string = textContent
            copied = true
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              copied = false
            }
          } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
          }
          .accessibilityLabel(copied ? tr("已复制") : tr("复制内容"))
        }
        if let localURL {
          ShareLink(item: localURL) {
            Image(systemName: "square.and.arrow.up")
          }
          .accessibilityLabel(tr("分享"))
        }
      }
    }
    .task(id: "\(project.id)|\(relativePath)") {
      await load()
    }
    .onDisappear {
      cleanupTempFile()
    }
  }

  @ViewBuilder private func contentView(for meta: ProjectFileMeta) -> some View {
    VStack(spacing: 0) {
      if let artifact, !artifact.summary.isEmpty {
        HStack(alignment: .firstTextBaseline, spacing: Deernova.space2) {
          Text(artifact.summary)
            .font(.footnote).foregroundStyle(.inkSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
          if artifact.turn > 0 {
            Text("#\(artifact.turn)")
              .font(.caption.monospacedDigit()).foregroundStyle(.inkTertiary)
          }
        }
        .padding(.horizontal, Deernova.pageMargin)
        .padding(.vertical, Deernova.space2)
        .background(.surface)
        Divider()
      }

      switch meta.kind {
      case "audio":
        if let localURL {
          AudioPlayerView(url: localURL, fileName: meta.name, fileSize: meta.size)
        }
      case "video":
        if let localURL {
          VideoPlayerContainer(url: localURL)
        }
      case "image":
        if let imageContent {
          ZoomableImageView(image: imageContent)
        } else {
          binaryFallback(meta)
        }
      case "pdf":
        if let localURL {
          PDFViewerRepresentable(url: localURL)
            .ignoresSafeArea(edges: .bottom)
        }
      case "md":
        if let textContent {
          VStack(spacing: 0) {
            Picker(tr("预览方式"), selection: $markdownSource) {
              Text(tr("预览")).tag(false)
              Text(tr("源码")).tag(true)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, Deernova.pageMargin)
            .padding(.vertical, Deernova.space2)
            .background(.surface)
            Divider()
            ScrollView {
              if markdownSource {
                Text(textContent)
                  .font(.footnote.monospaced())
                  .foregroundStyle(.ink)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(Deernova.pageMargin)
              } else {
                MarkdownDocumentView(source: textContent)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(Deernova.pageMargin)
              }
            }
            .background(.surfaceRaised)
          }
        } else {
          binaryFallback(meta)
        }
      default:
        if let textContent {
          ScrollView([.vertical, .horizontal]) {
            Text(textContent)
              .font(.footnote.monospaced())
              .foregroundStyle(.ink)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(Deernova.pageMargin)
          }
          .background(.surfaceRaised)
        } else {
          binaryFallback(meta)
        }
      }
    }
  }

  private func binaryFallback(_ meta: ProjectFileMeta) -> some View {
    VStack(spacing: Deernova.space4) {
      Mark(fileMarkForName(meta.name), size: 32)
        .foregroundStyle(.inkSecondary)
        .frame(width: 56, height: 56)
        .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.radiusMd))
        .overlay {
          RoundedRectangle(cornerRadius: Deernova.radiusMd)
            .strokeBorder(.line, lineWidth: Deernova.strokeLine)
        }
      VStack(spacing: Deernova.space1) {
        Text(meta.name).font(.callout.weight(.medium)).foregroundStyle(.ink)
          .multilineTextAlignment(.center)
        Text(
          meta.size > maxInlineTextBytes && meta.text
            ? tr("文件较大（%@），请下载或在本地打开查看", formatByteCount(meta.size))
            : tr("暂不支持直接预览此格式（%@）", formatByteCount(meta.size))
        )
        .font(.footnote).foregroundStyle(.inkSecondary)
        .multilineTextAlignment(.center)
      }
      if let localURL {
        ShareLink(item: localURL) {
          Label(tr("分享"), systemImage: "square.and.arrow.up")
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, Deernova.space4)
            .frame(minHeight: Deernova.buttonHeightMd)
            .foregroundStyle(.onAccent)
            .background(.ink, in: Capsule())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(Deernova.space6)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func cleanupTempFile() {
    if let url = localURL {
      let dir = url.deletingLastPathComponent()
      localURL = nil
      try? FileManager.default.removeItem(at: dir)
    }
  }

  private func load() async {
    cleanupTempFile()
    loading = true
    error = nil
    meta = nil
    textContent = nil
    imageContent = nil
    do {
      let info: ProjectFileMeta = try await api.get(
        "/projects/file", query: ["project": project.id, "path": relativePath, "meta": "1"])
      if Task.isCancelled { return }
      meta = info
      let downloaded = try await api.downloadFile(
        "/projects/file", query: ["project": project.id, "path": relativePath], filename: info.name)
      if Task.isCancelled {
        try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent())
        return
      }
      localURL = downloaded
      if info.kind == "image" {
        let img = await Task.detached(priority: .userInitiated) {
          UIImage(contentsOfFile: downloaded.path)
        }.value
        if !Task.isCancelled { imageContent = img }
      } else if info.text && info.size <= maxInlineTextBytes {
        let txt = await Task.detached(priority: .userInitiated) {
          try? String(contentsOf: downloaded, encoding: .utf8)
        }.value
        if !Task.isCancelled { textContent = txt }
      }
      loading = false
    } catch {
      if !Task.isCancelled {
        self.error = error.localizedDescription
        loading = false
      }
    }
  }
}

private struct AudioPlayerView: View {
  let url: URL
  let fileName: String
  let fileSize: Int

  @State private var player: AVPlayer?
  @State private var playing = false
  @State private var currentTime: Double = 0
  @State private var duration: Double = 0
  @State private var scrubbing = false
  @State private var rateIndex = 1

  var body: some View {
    ScrollView {
      VStack(spacing: Deernova.space5) {
        HStack(spacing: Deernova.space3) {
          Mark(fileMarkForName(fileName), size: 22)
            .foregroundStyle(.inkSecondary)
            .frame(width: 44, height: 44)
            .background(.surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.radiusMd))
          VStack(alignment: .leading, spacing: 3) {
            Text(fileName).font(.callout.weight(.medium)).foregroundStyle(.ink).lineLimit(2)
            Text(
              duration > 0
                ? "\(formatByteCount(fileSize))  \(formatClock(duration))"
                : formatByteCount(fileSize)
            )
            .font(.caption.monospacedDigit()).foregroundStyle(.inkTertiary)
          }
          Spacer(minLength: 0)
        }

        VStack(spacing: Deernova.space2) {
          Slider(
            value: Binding(
              get: { currentTime },
              set: { next in
                currentTime = next
                player?.seek(to: CMTime(seconds: next, preferredTimescale: 600))
              }
            ),
            in: 0...max(duration, 1),
            onEditingChanged: { editing in scrubbing = editing }
          )
          .tint(.ink)
          .disabled(duration <= 0)

          HStack {
            Text(formatClock(currentTime))
            Spacer()
            Text(duration > 0 ? formatClock(duration) : "--:--")
          }
          .font(.caption.monospacedDigit())
          .foregroundStyle(.inkTertiary)
        }

        HStack {
          Button {
            rateIndex = (rateIndex + 1) % playbackRates.count
            if playing { player?.rate = playbackRates[rateIndex] }
          } label: {
            Text(rateLabel)
              .font(.caption.weight(.medium).monospacedDigit())
              .foregroundStyle(.inkSecondary)
              .frame(minWidth: 44, minHeight: Deernova.hitMin)
              .contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(tr("倍速"))

          Spacer()

          HStack(spacing: Deernova.space4) {
            Button {
              seek(by: -10)
            } label: {
              Image(systemName: "gobackward.10")
                .font(.title3)
                .foregroundStyle(.inkSecondary)
                .frame(width: Deernova.hitMin, height: Deernova.hitMin)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(tr("快退 10 秒"))

            Button {
              togglePlay()
            } label: {
              Image(systemName: playing ? "pause.fill" : "play.fill")
                .font(.title3)
                .foregroundStyle(.onAccent)
                .frame(width: 52, height: 52)
                .background(.ink, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(playing ? tr("暂停") : tr("播放"))

            Button {
              seek(by: 10)
            } label: {
              Image(systemName: "goforward.10")
                .font(.title3)
                .foregroundStyle(.inkSecondary)
                .frame(width: Deernova.hitMin, height: Deernova.hitMin)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(tr("快进 10 秒"))
          }

          Spacer()
          Color.clear.frame(width: 44, height: 1)
        }
      }
      .padding(Deernova.space5)
      .background(.surfaceRaised, in: RoundedRectangle(cornerRadius: Deernova.cardRadius))
      .overlay {
        RoundedRectangle(cornerRadius: Deernova.cardRadius)
          .strokeBorder(.line, lineWidth: Deernova.strokeLine)
      }
      .padding(Deernova.pageMargin)
      .padding(.top, Deernova.space6)
    }
    .task(id: url) {
      try? AVAudioSession.sharedInstance().setCategory(.playback)
      try? AVAudioSession.sharedInstance().setActive(true)
      let asset = AVURLAsset(url: url)
      let item = AVPlayerItem(asset: asset)
      let av = AVPlayer(playerItem: item)
      player = av
      if let cm = try? await asset.load(.duration) {
        let secs = cm.seconds
        if secs.isFinite && secs > 0 { duration = secs }
      }
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(200))
        guard !Task.isCancelled else { break }
        if !scrubbing {
          let sec = av.currentTime().seconds
          if sec.isFinite && sec >= 0 { currentTime = sec }
        }
        if playing && av.timeControlStatus == .paused && duration > 0
          && currentTime >= duration - 0.1
        {
          playing = false
          await av.seek(to: .zero)
          currentTime = 0
        }
      }
    }
    .onDisappear {
      player?.pause()
      player = nil
      playing = false
    }
  }

  private var rateLabel: String {
    let r = playbackRates[rateIndex]
    return r == Float(Int(r)) ? "\(Int(r))×" : "\(r)×"
  }

  private func togglePlay() {
    guard let player else { return }
    if playing {
      player.pause()
      playing = false
    } else {
      if duration > 0 && currentTime >= duration - 0.1 {
        player.seek(to: .zero)
        currentTime = 0
      }
      player.play()
      player.rate = playbackRates[rateIndex]
      playing = true
    }
  }

  private func seek(by delta: Double) {
    guard let player else { return }
    let target = max(
      0, min(duration > 0 ? duration : currentTime + max(0, delta), currentTime + delta))
    currentTime = target
    player.seek(to: CMTime(seconds: target, preferredTimescale: 600))
  }
}

private struct VideoPlayerContainer: View {
  let url: URL
  @State private var player: AVPlayer?

  var body: some View {
    Group {
      if let player {
        VideoPlayer(player: player)
          .ignoresSafeArea(edges: .bottom)
      } else {
        ProgressView()
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .onAppear {
      try? AVAudioSession.sharedInstance().setCategory(.playback)
      try? AVAudioSession.sharedInstance().setActive(true)
      player = AVPlayer(url: url)
    }
    .onDisappear {
      player?.pause()
      player = nil
    }
  }
}

private struct ZoomableImageView: View {
  let image: UIImage
  @State private var scale: CGFloat = 1
  @State private var lastScale: CGFloat = 1

  var body: some View {
    ScrollView([.horizontal, .vertical]) {
      Image(uiImage: image)
        .resizable()
        .scaledToFit()
        .scaleEffect(scale)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(Deernova.space4)
        .gesture(
          MagnificationGesture()
            .onChanged { value in scale = min(max(1, lastScale * value), 5) }
            .onEnded { _ in lastScale = scale }
        )
        .onTapGesture(count: 2) {
          withAnimation(.easeInOut(duration: 0.2)) {
            scale = scale > 1 ? 1 : 2.2
            lastScale = scale
          }
        }
    }
    .background(.surfaceSunken)
  }
}

private struct PDFViewerRepresentable: UIViewRepresentable {
  let url: URL
  func makeUIView(context: Context) -> PDFView {
    let view = PDFView()
    view.autoScales = true
    view.displayMode = .singlePageContinuous
    view.document = PDFDocument(url: url)
    return view
  }
  func updateUIView(_ view: PDFView, context: Context) {}
}

private struct MarkdownDocumentView: View {
  let source: String
  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      ForEach(Array(source.components(separatedBy: "\n\n").enumerated()), id: \.offset) {
        _, block in
        let trimmed = block.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          if let attributed = try? AttributedString(
            markdown: trimmed,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
          ) {
            Text(attributed).font(.body).foregroundStyle(.ink).textSelection(.enabled)
          } else {
            Text(trimmed).font(.body).foregroundStyle(.ink).textSelection(.enabled)
          }
        }
      }
    }
  }
}
