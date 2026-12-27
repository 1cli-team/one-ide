import SwiftUI

struct Mark: View {
  let name: String
  let size: CGFloat
  init(_ name: String, size: CGFloat = Deernova.iconSizeLg) {
    self.name = name
    self.size = size
  }
  var body: some View {
    Image(name).resizable().scaledToFit().frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// Shared renderer for Deernova single-stroke AI curves on a 24×24 grid.
private func drawCurveLoader(
  in context: inout GraphicsContext,
  size: CGSize,
  unitPath: Path,
  head: CGFloat?,
  trail: CGFloat = 0.30
) {
  let dim = min(size.width, size.height)
  let transform = CGAffineTransform(scaleX: dim, y: dim)
  let track = unitPath.applying(transform)
  let baseWidth = 1.75 * (dim / 24)

  var trackContext = context
  trackContext.opacity = head == nil ? 1 : 0.16
  trackContext.stroke(
    track,
    with: .foreground,
    style: StrokeStyle(lineWidth: baseWidth, lineCap: .round, lineJoin: .round)
  )

  guard let head else { return }
  let pieces = 8
  for i in 0..<pieces {
    let a = CGFloat(i) / CGFloat(pieces)
    let b = CGFloat(i + 1) / CGFloat(pieces)
    var from = head - trail * b
    var to = head - trail * a
    let width = baseWidth * (1 - 0.6 * (a + b) / 2)
    let style = StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
    if from < 0 { from += 1 }
    if to <= 0 { to += 1 }
    if from < to {
      context.stroke(track.trimmedPath(from: from, to: to), with: .foreground, style: style)
    } else {
      context.stroke(track.trimmedPath(from: from, to: 1), with: .foreground, style: style)
      context.stroke(track.trimmedPath(from: 0, to: to), with: .foreground, style: style)
    }
  }
}

private let thinkingRoseUnitPath: Path = {
  // Deernova thinking curve: 3-petal rose r = |cos(3θ)|^0.6 on 24×24 grid.
  let samples = 240
  let scale = 9.0
  var path = Path()
  for i in 0..<samples {
    let t = Double(i) / Double(samples) * .pi
    let c = cos(3 * t)
    let r = (c >= 0 ? 1.0 : -1.0) * pow(abs(c), 0.6)
    let x = (12 + r * cos(t) * scale) / 24
    let y = (12 + r * sin(t) * scale) / 24
    let p = CGPoint(x: x, y: y)
    if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
  }
  path.closeSubpath()
  return path
}()

/// Static Deernova `thinking` glyph (resting state of the 3-petal rose curve).
struct ThinkingIcon: View {
  var size: CGFloat = Deernova.iconSizeMd
  var body: some View {
    Canvas { context, canvasSize in
      drawCurveLoader(in: &context, size: canvasSize, unitPath: thinkingRoseUnitPath, head: nil)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// Deernova `thinking` AI loader (3-petal rose, 5.2s period).
struct ThinkingLoader: View {
  var size: CGFloat = Deernova.iconSizeMd
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    Group {
      if reduceMotion {
        ThinkingIcon(size: size)
      } else {
        TimelineView(.animation) { timeline in
          let head = CGFloat(
            timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 5.2) / 5.2)
          Canvas { context, canvasSize in
            drawCurveLoader(
              in: &context, size: canvasSize, unitPath: thinkingRoseUnitPath, head: head)
          }
        }
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// Deernova `working` AI loader (1:2 Lissajous ∞ curve on a 24×24 grid).
/// Use strictly once per screen on the primary AI status line; list/secondary rows use `ProgressView`.
struct WorkingLoader: View {
  var size: CGFloat = Deernova.iconSizeMd
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let unitPath: Path = {
    let samples = 180
    let raw: [CGPoint] = (0..<samples).map { i in
      let t = Double(i) / Double(samples) * .pi * 2
      return CGPoint(x: sin(t), y: sin(2 * t) / 2)
    }
    let scale = 17.0 / 2.0
    var path = Path()
    for (idx, pt) in raw.enumerated() {
      let p = CGPoint(x: (12 + pt.x * scale) / 24, y: (12 + pt.y * scale) / 24)
      if idx == 0 { path.move(to: p) } else { path.addLine(to: p) }
    }
    path.closeSubpath()
    return path
  }()

  var body: some View {
    Group {
      if reduceMotion {
        Canvas { context, canvasSize in
          drawCurveLoader(in: &context, size: canvasSize, unitPath: Self.unitPath, head: nil)
        }
      } else {
        TimelineView(.animation) { timeline in
          let head = CGFloat(
            timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 3.0) / 3.0)
          Canvas { context, canvasSize in
            drawCurveLoader(in: &context, size: canvasSize, unitPath: Self.unitPath, head: head)
          }
        }
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

extension View {
  func workRow() -> some View {
    listRowInsets(
      EdgeInsets(
        top: Deernova.space1, leading: Deernova.pageMargin, bottom: Deernova.space1,
        trailing: Deernova.pageMargin)
    )
    .listRowBackground(Color.clear)
  }
  func workspaceList() -> some View {
    listStyle(.plain).scrollContentBackground(.hidden).background(.surface)
      .environment(\.defaultMinListRowHeight, Deernova.rowHeight)
      .scrollDismissesKeyboard(.interactively)
  }
}

struct LoadingRows: View {
  var body: some View {
    ForEach(0..<3, id: \.self) { _ in
      Text(tr("正在读取项目数据")).redacted(reason: .placeholder).foregroundStyle(.inkTertiary)
        .accessibilityHidden(true)
    }
  }
}
struct RetryRow: View {
  let message: String
  let retry: () async -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: Deernova.space2) {
      Text(message).font(.footnote).foregroundStyle(.danger)
      Button(tr("重试")) { Task { await retry() } }.buttonStyle(.borderless)
    }
  }
}

struct UnderlineTab<Selection: Hashable>: Identifiable {
  let value: Selection
  let title: String
  let count: Int?
  var id: Selection { value }
  init(_ value: Selection, title: String, count: Int? = nil) {
    self.value = value
    self.title = title
    self.count = count
  }
}

struct UnderlineTabBar<Selection: Hashable>: View {
  let items: [UnderlineTab<Selection>]
  @Binding var selection: Selection
  @Namespace private var underline
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: Deernova.space5) {
      ForEach(items) { item in
        let active = selection == item.value
        Button {
          if reduceMotion {
            selection = item.value
          } else {
            withAnimation(.easeOut(duration: Deernova.durationBase)) {
              selection = item.value
            }
          }
        } label: {
          HStack(spacing: 5) {
            Text(item.title)
              .font(.subheadline.weight(active ? .medium : .regular))
              .foregroundStyle(active ? .ink : .inkTertiary)
            if let count = item.count, count > 0 {
              Text(count.formatted())
                .font(.caption.monospacedDigit())
                .foregroundStyle(.inkTertiary)
            }
          }
          .padding(.vertical, 10)
          .contentShape(.rect)
          .overlay(alignment: .bottom) {
            if active {
              Capsule()
                .fill(.ink)
                .frame(height: 2)
                .matchedGeometryEffect(id: "tabIndicator", in: underline)
            }
          }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
      }
      Spacer(minLength: 0)
    }
    .overlay(alignment: .bottom) { Divider() }
  }
}

struct CollapsibleContent<Content: View>: View {
  let lineLimit: Int
  var selectableWhenExpanded = false
  @ViewBuilder let content: () -> Content
  @State private var expanded = false
  @State private var fullHeight: CGFloat = 0
  @State private var previewHeight: CGFloat = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let base = content()
    let preview = base.lineLimit(lineLimit).fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGFloat.self) {
        $0.size.height
      } action: {
        previewHeight = $0
      }
    let full = base.fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGFloat.self) {
        $0.size.height
      } action: {
        fullHeight = $0
      }
    VStack(alignment: .leading, spacing: 0) {
      if expanded {
        Group {
          if selectableWhenExpanded {
            full.textSelection(.enabled)
          } else {
            full
          }
        }
        .background { preview.hidden() }
      } else {
        preview.background { full.hidden() }
      }
      if fullHeight > previewHeight + 1 {
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: Deernova.durationBase)) {
            expanded.toggle()
          }
        } label: {
          Text(tr(expanded ? "收起" : "展开全文"))
            .font(.caption).foregroundStyle(.inkTertiary)
            .padding(.top, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(tr(expanded ? "已展开" : "已收起"))
      }
    }
  }
}

struct CollapsibleText: View {
  let text: String
  let lineLimit: Int
  var font: Font = .callout
  var color: Color = .inkSecondary

  var body: some View {
    CollapsibleContent(lineLimit: lineLimit, selectableWhenExpanded: true) {
      Text(text)
        .font(font)
        .foregroundStyle(color)
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}
