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

/// Precomputed Deernova curve fitted to the 24×24 grid (normalized 0...1) with cumulative arc lengths.
private struct FittedCurve {
  let points: [CGPoint]
  let lengths: [CGFloat]
  let total: CGFloat
  let unitPath: Path

  init(samples: Int = 240, extent: Double, sample: (Double) -> (Double, Double)) {
    let raw = (0..<samples).map { i in sample(Double(i) / Double(samples)) }
    let minX = raw.map(\.0).min() ?? -1
    let maxX = raw.map(\.0).max() ?? 1
    let minY = raw.map(\.1).min() ?? -1
    let maxY = raw.map(\.1).max() ?? 1
    let span = max(maxX - minX, maxY - minY, 1e-6)
    let scale = extent / span
    let cx = (minX + maxX) / 2
    let cy = (minY + maxY) / 2

    var pts = raw.map { x, y in
      CGPoint(x: (12 + (x - cx) * scale) / 24, y: (12 + (y - cy) * scale) / 24)
    }
    if let first = pts.first { pts.append(first) }

    var lens: [CGFloat] = [0]
    lens.reserveCapacity(pts.count)
    for i in 1..<pts.count {
      let dx = pts[i].x - pts[i - 1].x
      let dy = pts[i].y - pts[i - 1].y
      lens.append(lens[i - 1] + hypot(dx, dy))
    }

    var path = Path()
    for (idx, p) in pts.enumerated() {
      if idx == 0 { path.move(to: p) } else { path.addLine(to: p) }
    }
    path.closeSubpath()

    self.points = pts
    self.lengths = lens
    self.total = lens.last ?? 1
    self.unitPath = path
  }

  func point(at share: CGFloat) -> CGPoint {
    let wrapped = ((share.truncatingRemainder(dividingBy: 1)) + 1).truncatingRemainder(
      dividingBy: 1)
    let target = wrapped * total
    var low = 0
    var high = lengths.count - 1
    while high - low > 1 {
      let mid = (low + high) >> 1
      if lengths[mid] < target { low = mid } else { high = mid }
    }
    let span = max(lengths[high] - lengths[low], 1e-6)
    let k = (target - lengths[low]) / span
    let a = points[low]
    let b = points[high]
    return CGPoint(x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k)
  }

  func segmentPath(from: CGFloat, to: CGFloat, scale dim: CGFloat) -> Path {
    let steps = max(2, Int(ceil((to - from) * 96)))
    var path = Path()
    for i in 0...steps {
      let s = from + (to - from) * CGFloat(i) / CGFloat(steps)
      let p = point(at: s)
      let scaled = CGPoint(x: p.x * dim, y: p.y * dim)
      if i == 0 { path.move(to: scaled) } else { path.addLine(to: scaled) }
    }
    return path
  }
}

/// Shared renderer for Deernova single-stroke AI curves on a 24×24 grid.
private func drawCurveLoader(
  in context: inout GraphicsContext,
  size: CGSize,
  curve: FittedCurve,
  head: CGFloat?,
  trail: CGFloat = 0.30
) {
  let dim = min(size.width, size.height)
  let transform = CGAffineTransform(scaleX: dim, y: dim)
  let track = curve.unitPath.applying(transform)
  let baseWidth = 1.75 * (dim / 24)

  var trackContext = context
  trackContext.opacity = head == nil ? 1 : 0.16
  trackContext.stroke(
    track,
    with: .foreground,
    style: StrokeStyle(lineWidth: baseWidth, lineCap: .round, lineJoin: .round)
  )

  guard let rawHead = head else { return }
  let normalizedHead =
    ((rawHead.truncatingRemainder(dividingBy: 1)) + 1).truncatingRemainder(dividingBy: 1)
  let pieces = 8
  for i in 0..<pieces {
    let a = CGFloat(i) / CGFloat(pieces)
    let b = CGFloat(i + 1) / CGFloat(pieces)
    let from = normalizedHead - trail * b
    let to = normalizedHead - trail * a
    let width = baseWidth * (1 - 0.6 * (a + b) / 2)
    let style = StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
    context.stroke(
      curve.segmentPath(from: from, to: to, scale: dim), with: .foreground, style: style)
  }
}

private let thinkingRoseCurve = FittedCurve(samples: 240, extent: 16.5) { t in
  // Deernova thinking curve: 3-petal rose r = |cos(3θ)|^0.6, rotated so one petal points up.
  let theta = t * .pi
  let c = cos(3 * theta)
  let r = (c >= 0 ? 1.0 : -1.0) * pow(abs(c), 0.6)
  return (r * cos(theta - .pi / 2), r * sin(theta - .pi / 2))
}

private let workingInfinityCurve = FittedCurve(samples: 180, extent: 17.0) { t in
  // Deernova working curve: 1:2 Lissajous ∞ figure.
  let a = t * .pi * 2
  return (sin(a), sin(2 * a) / 2)
}

/// Static Deernova `thinking` glyph (resting state of the 3-petal rose curve).
struct ThinkingIcon: View {
  var size: CGFloat = Deernova.iconSizeMd
  var body: some View {
    Canvas { context, canvasSize in
      drawCurveLoader(in: &context, size: canvasSize, curve: thinkingRoseCurve, head: nil)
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
          let head = CGFloat(timeline.date.timeIntervalSinceReferenceDate / 5.2)
          Canvas { context, canvasSize in
            drawCurveLoader(
              in: &context, size: canvasSize, curve: thinkingRoseCurve, head: head, trail: 0.32)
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

  var body: some View {
    Group {
      if reduceMotion {
        Canvas { context, canvasSize in
          drawCurveLoader(in: &context, size: canvasSize, curve: workingInfinityCurve, head: nil)
        }
      } else {
        TimelineView(.animation) { timeline in
          let head = CGFloat(timeline.date.timeIntervalSinceReferenceDate / 3.0)
          Canvas { context, canvasSize in
            drawCurveLoader(
              in: &context, size: canvasSize, curve: workingInfinityCurve, head: head, trail: 0.30)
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
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Deernova.space5) {
        tabs
        Spacer(minLength: 0)
      }
      VStack(alignment: .leading, spacing: 0) { tabs }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .overlay(alignment: .bottom) { Divider() }
  }

  private var tabs: some View {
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
