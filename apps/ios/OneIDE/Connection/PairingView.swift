import AVFoundation
import SwiftUI
import VisionKit

struct PairingView: View {
  let connected: (Computer) -> Void
  @State private var scanning = false
  @State private var code = ""
  @State private var manual = false
  @State private var working = false
  @State private var problem: String?
  @State private var name = "iPhone"
  @State private var settings = false
  @FocusState private var entering: Bool
  @Environment(\.accessibilityReduceMotion) private var reduce
  @Environment(\.scenePhase) private var phase

  var body: some View {
    NavigationStack {
      GeometryReader { proxy in
        ScrollView {
          VStack(spacing: Deernova.space6) {
            if manual {
              HStack(spacing: Deernova.space2) {
                Image("one").resizable().frame(width: Deernova.space8, height: Deernova.space8)
                Text("One IDE").font(.title3.weight(.semibold))
                Spacer()
              }
              SecureField(tr("粘贴配对信息"), text: $code)
                .textContentType(.oneTimeCode).textInputAutocapitalization(.never)
                .autocorrectionDisabled().focused($entering).submitLabel(.go)
                .onSubmit { pair(code) }
                .padding(.horizontal, Deernova.space4).frame(minHeight: Deernova.fieldHeight)
                .background(
                  .surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.fieldRadius)
                )
                .onAppear { entering = true }
                .onChange(of: code) { _, _ in problem = nil }
            } else {
              finder.frame(width: min(proxy.size.width * 0.64, 256))
              Text(scanning ? tr("对准电脑上的配对二维码") : tr("在电脑端打开「设置 → 手机连接」"))
                .font(.footnote).foregroundStyle(.inkSecondary).multilineTextAlignment(.center)
            }
            if let problem {
              Text(problem).font(.footnote).foregroundStyle(.danger)
            }
            VStack(spacing: Deernova.space1) {
              Button {
                if manual { pair(code) } else if scanning { scanning = false } else { scan() }
              } label: {
                Text(
                  working ? tr("正在连接…") : manual ? tr("连接电脑") : scanning ? tr("取消扫描") : tr("扫码连接电脑")
                )
                .font(.callout.weight(.semibold)).frame(maxWidth: .infinity)
                .frame(minHeight: Deernova.buttonHeightLg)
                .foregroundStyle(.onAccent).background(.ink, in: .capsule)
              }.buttonStyle(.plain).disabled(working || (manual && code.isEmpty))
              Button(manual ? tr("返回扫码") : tr("粘贴配对信息")) {
                problem = nil
                scanning = false
                code = ""
                manual.toggle()
              }.font(.subheadline).foregroundStyle(.inkSecondary).frame(minHeight: Deernova.hitMin)
            }
          }
          .frame(maxWidth: 320)
          .padding(Deernova.space6)
          .frame(maxWidth: .infinity, minHeight: proxy.size.height)
          .animation(reduce ? nil : .easeOut(duration: Deernova.durationBase), value: manual)
          .animation(reduce ? nil : .easeOut(duration: Deernova.durationBase), value: scanning)
          .disabled(working)
        }.scrollBounceBehavior(.basedOnSize).scrollDismissesKeyboard(.interactively)
      }
      .background(.surface)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button {
            scanning = false
            settings = true
          } label: {
            Image(systemName: "slider.horizontal.3")
          }
          .accessibilityLabel(tr("连接设置与帮助")).disabled(working)
        }
      }
      .sheet(isPresented: $settings) {
        NavigationStack {
          Form {
            AppearancePicker()
            LanguagePicker()
            LabeledContent(tr("设备名称")) {
              TextField("iPhone", text: $name).multilineTextAlignment(.trailing)
            }
            Section(tr("如何连接")) {
              Text(tr("电脑端首次使用选「开启并配对」，已开启连接时选「配对手机」。"))
              Text(tr("同一局域网可直接扫码。远程使用时，两端都需连接 Tailscale 等私有网络，电脑端选择对应地址。"))
              Text(tr("配对后可自动重连，电脑需保持唤醒并运行 One IDE。"))
            }.font(.subheadline).foregroundStyle(.inkSecondary)
          }.scrollContentBackground(.hidden).background(.canvas)
            .navigationTitle(tr("连接设置")).navigationBarTitleDisplayMode(.inline)
            .toolbar {
              ToolbarItem(placement: .confirmationAction) { Button(tr("完成")) { settings = false } }
            }
        }.preferredColorScheme(Preferences.shared.appearance.scheme).presentationDetents([
          .medium, .large,
        ])
      }
      .onChange(of: phase) { _, value in if value == .background { scanning = false } }
    }
  }

  private var finder: some View {
    ZStack {
      Color.clear.aspectRatio(1, contentMode: .fit)
        .overlay {
          if scanning {
            Scanner(
              found: { text in
                guard scanning else { return }
                scanning = false
                pair(text)
              },
              failed: {
                if scanning { fallback() }
              }
            ).clipShape(RoundedRectangle(cornerRadius: Deernova.radiusXl))
          } else {
            VStack(spacing: Deernova.space2) {
              Image("one").resizable().frame(width: Deernova.space16, height: Deernova.space16)
              Text("One IDE").font(.title2.weight(.semibold))
            }.accessibilityElement(children: .combine)
          }
        }
      RoundedRectangle(cornerRadius: Deernova.radiusXl)
        .strokeBorder(scanning ? Color.white : .lineControl, lineWidth: Deernova.strokeControl)
        .mask {
          VStack(spacing: 0) {
            corners
            Spacer(minLength: 0)
            corners
          }
        }.allowsHitTesting(false)
    }.aspectRatio(1, contentMode: .fit)
      .contentShape(.rect)
      .onTapGesture { if !scanning && !working { scan() } }
  }
  private var corners: some View {
    HStack(spacing: 0) {
      Rectangle().frame(width: Deernova.space8)
      Spacer(minLength: 0)
      Rectangle().frame(width: Deernova.space8)
    }.frame(height: Deernova.space8)
  }
  func fallback() {
    scanning = false
    manual = true
    problem = tr("相机不可用，请粘贴电脑端的配对信息。")
  }
  func scan() {
    problem = nil
    Task {
      guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video),
        DataScannerViewController.isAvailable
      else {
        fallback()
        return
      }
      if !manual && !settings { scanning = true }
    }
  }
  func pair(_ value: String) {
    guard !working, !value.isEmpty else { return }
    entering = false
    problem = nil
    working = true
    let device = name.trimmingCharacters(in: .whitespacesAndNewlines)
    Task {
      defer { working = false }
      do {
        connected(try await API.pair(value, name: device.isEmpty ? "iPhone" : device))
      } catch let error as URLError {
        let reason: String
        switch error.code {
        case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
          .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .cancelled,
          .userCancelledAuthentication:
          reason = tr("无法验证电脑证书，请更新桌面端并重新扫码。")
        case .cannotConnectToHost, .timedOut:
          reason = tr("电脑未响应，请确认手机连接已开启，且两端在同一局域网或 Tailscale 网络。")
        default:
          reason = tr("连接失败，请检查两端网络和本地网络权限。")
        }
        problem = reason + " (\(error.code.rawValue))"
      } catch {
        problem = error.localizedDescription
      }
    }
  }
}

private struct Scanner: UIViewControllerRepresentable {
  let found: (String) -> Void
  let failed: () -> Void
  func makeCoordinator() -> Delegate { Delegate(found) }
  func makeUIViewController(context: Context) -> DataScannerViewController {
    let vc = DataScannerViewController(
      recognizedDataTypes: [.barcode(symbologies: [.qr])], recognizesMultipleItems: false,
      isGuidanceEnabled: false, isHighlightingEnabled: true)
    vc.delegate = context.coordinator
    Task { @MainActor in
      guard vc.delegate != nil else { return }
      do { try vc.startScanning() } catch { failed() }
    }
    return vc
  }
  func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}
  static func dismantleUIViewController(_ vc: DataScannerViewController, coordinator: Delegate) {
    vc.delegate = nil
    vc.stopScanning()
  }
  @MainActor final class Delegate: NSObject, DataScannerViewControllerDelegate {
    var found: ((String) -> Void)?
    init(_ found: @escaping (String) -> Void) { self.found = found }
    func dataScanner(
      _ scanner: DataScannerViewController, didAdd items: [RecognizedItem],
      allItems: [RecognizedItem]
    ) {
      for case .barcode(let barcode) in items {
        if let text = barcode.payloadStringValue, text.hasPrefix("oneide:1:") {
          scanner.stopScanning()
          found?(text)
          found = nil
          return
        }
      }
    }
  }
}
