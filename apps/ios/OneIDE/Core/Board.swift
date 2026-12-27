import SwiftUI

@MainActor @Observable final class Board {
  let api: API
  var home: Snapshot?
  var snapshot: Snapshot?
  var project = ""
  private var refreshError: Error?
  private(set) var retrying = false
  var reconnecting: Bool {
    guard let error = refreshError as? URLError else { return false }
    switch error.code {
    case .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost,
      .cannotFindHost, .timedOut, .dataNotAllowed, .dnsLookupFailed:
      return true
    default: return false
    }
  }
  var issue: String? {
    guard let error = refreshError else { return nil }
    if reconnecting {
      return api.computer.usesSharedAddressSpace
        ? tr("请确认手机和电脑已接入同一私有网络（如 Tailscale）。")
        : tr("请确认两端在同一局域网，并已在电脑上开启手机连接。")
    }
    if error is DecodingError { return tr("无法读取电脑返回的数据，请检查两端的应用版本。") }
    return error.localizedDescription
  }
  var working = false
  var notice: String?
  private var revision = 0
  init(_ computer: Computer) { api = API(computer) }
  func retry() async {
    guard !retrying else { return }
    retrying = true
    defer { retrying = false }
    await refresh()
  }
  func refresh() async {
    revision += 1
    let current = revision
    let target = project
    do {
      var query = target.isEmpty ? ["overview": "1"] : ["project": target]
      if let snapshot, snapshot.project == target, let since = snapshot.mobile?.revision {
        query["since"] = since
      }
      let state: Snapshot? = try await api.get("/state", query: query)
      guard current == revision, target == project, !Task.isCancelled else { return }
      if let state {
        if target.isEmpty && home != state { home = state }
        if snapshot != state { snapshot = state }
      }
      refreshError = nil
    } catch {
      if current == revision && target == project && !Task.isCancelled {
        refreshError = error
      }
    }
  }
  func refreshHome() async {
    do {
      let state: Snapshot = try await api.get("/state", query: ["overview": "1"])
      if !Task.isCancelled, home != state { home = state }
    } catch {
      // Keep existing home snapshot until next overview poll.
    }
  }
  func perform(_ operation: () async throws -> Void) async {
    guard !working else { return }
    working = true
    defer { working = false }
    do {
      try await operation()
      await refresh()
    } catch { notice = error.localizedDescription }
  }
  func action(_ path: String, _ fields: [String: String]) {
    Task { await perform { try await api.write(path, fields) } }
  }
}
