import CryptoKit
import Foundation
import Network
import Security

struct Notice: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { Language.saved.diagnostic(message) }
}

struct Computer: Codable, Sendable {
  let address: String
  let pin: String
  let token: String

  // 100.64.0.0/10 is also used by private networks other than Tailscale.
  var usesSharedAddressSpace: Bool {
    guard let host = address.split(separator: ":").first, let ip = IPv4Address(String(host)) else {
      return false
    }
    let bytes = ip.rawValue
    return bytes[0] == 100 && (64...127).contains(bytes[1])
  }

  private static var key: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "dev.1cli.one-ide.mobile", kSecAttrAccount as String: "computer",
    ]
  }
  static func saved() -> Self? {
    var query = key
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let bytes = result as? Data
    else { return nil }
    return try? JSONDecoder().decode(Self.self, from: bytes)
  }
  func save() throws {
    let attributes: [String: Any] = [
      kSecValueData as String: try JSONEncoder().encode(self),
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    var status = SecItemUpdate(Self.key as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(Self.key.merging(attributes) { _, new in new } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw Notice("无法将连接保存在钥匙串中，请重新配对。") }
  }
  static func forget() throws {
    let status = SecItemDelete(key as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw Notice("无法移除连接，请稍后再试。")
    }
  }
}

private final class PinnedServer: NSObject, URLSessionTaskDelegate {
  let pin: String
  init(_ pin: String) { self.pin = pin }
  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
    -> (URLSession.AuthChallengeDisposition, URLCredential?)
  {
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = challenge.protectionSpace.serverTrust,
      let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first
    else { return (.cancelAuthenticationChallenge, nil) }
    let hash = Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    // Trust only the QR-pinned leaf for this session. Still enforce the TLS
    // policy, including the address in the certificate and its validity dates.
    guard hash == pin,
      SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
      SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
      SecTrustEvaluateWithError(trust, nil)
    else { return (.cancelAuthenticationChallenge, nil) }
    return (.useCredential, URLCredential(trust: trust))
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
  ) async -> URLRequest? { nil }
}

final class API: Sendable {
  let computer: Computer
  private let session: URLSession
  init(_ computer: Computer) {
    self.computer = computer
    let config = URLSessionConfiguration.ephemeral
    config.tlsMinimumSupportedProtocolVersion = .TLSv13
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 35
    session = URLSession(
      configuration: config, delegate: PinnedServer(computer.pin), delegateQueue: nil)
  }
  deinit { session.invalidateAndCancel() }

  static func pair(_ text: String, name: String) async throws -> Computer {
    let parts = text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: ":")
    guard parts.count == 6, parts[0] == "oneide", parts[1] == "1",
      let ip = IPv4Address(parts[2]), ip.debugDescription == parts[2],
      let port = UInt16(parts[3]), port >= 1024, parts[4].count == 43, parts[5].count >= 20
    else { throw Notice("请使用 One IDE 设置中生成的配对信息。") }
    let b = ip.rawValue
    guard
      b[0] == 10 || (b[0] == 192 && b[1] == 168) || (b[0] == 172 && (16...31).contains(b[1]))
        || (b[0] == 100 && (64...127).contains(b[1])) || parts[2] == "127.0.0.1"
    else { throw Notice("只支持电脑的私有网络地址。") }
    let target = Computer(address: "\(parts[2]):\(port)", pin: parts[4], token: "")
    struct Reply: Decodable { let token: String }
    let reply: Reply = try await API(target).read(
      "/pair", body: try JSONEncoder().encode(["code": parts[5], "name": name]))
    let computer = Computer(address: target.address, pin: target.pin, token: reply.token)
    try computer.save()
    return computer
  }
  private func queryPath(_ path: String, query: [String: String]) -> String {
    var parts = URLComponents()
    parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
    let encoded = (parts.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    return path + "?" + encoded
  }
  func getData(_ path: String, query: [String: String]) async throws -> Data {
    try await request(queryPath(path, query: query))
  }
  func downloadFile(_ path: String, query: [String: String], filename: String) async throws -> URL {
    let fullPath = queryPath(path, query: query)
    guard fullPath.hasPrefix("/"),
      let url = URL(string: "https://" + computer.address + fullPath),
      url.scheme == "https", let host = url.host, let port = url.port,
      "\(host):\(port)" == computer.address
    else {
      throw Notice("电脑地址无效")
    }
    var req = URLRequest(url: url)
    if !computer.token.isEmpty {
      req.setValue("Bearer " + computer.token, forHTTPHeaderField: "Authorization")
    }
    let (tempURL, response) = try await session.download(for: req)
    guard let http = response as? HTTPURLResponse else {
      try? FileManager.default.removeItem(at: tempURL)
      throw Notice("没有收到电脑响应。")
    }
    if http.statusCode == 401 {
      try? FileManager.default.removeItem(at: tempURL)
      throw Notice("访问已撤销，请移除此电脑并重新配对。")
    }
    if http.statusCode == 403 {
      try? FileManager.default.removeItem(at: tempURL)
      throw Notice("请在电脑的「设置 → 手机连接」中检查授权并确认已更新桌面端。")
    }
    if http.statusCode != 200 {
      let msg = (try? String(contentsOf: tempURL, encoding: .utf8))?.trimmingCharacters(
        in: .whitespacesAndNewlines)
      try? FileManager.default.removeItem(at: tempURL)
      throw Notice(msg?.isEmpty == false ? msg! : "文件读取失败")
    }
    let safeName = (filename as NSString).lastPathComponent
    let destDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "one-ide-preview-\(UUID().uuidString)", isDirectory: true)
    let destURL = destDir.appendingPathComponent(safeName.isEmpty ? "file" : safeName)
    try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
    do {
      try FileManager.default.moveItem(at: tempURL, to: destURL)
    } catch {
      try? FileManager.default.removeItem(at: tempURL)
      try? FileManager.default.removeItem(at: destDir)
      throw error
    }
    return destURL
  }
  func get<T: Decodable>(_ path: String, query: [String: String]) async throws -> T {
    try await read(queryPath(path, query: query))
  }
  func post<Body: Encodable & Sendable, Reply: Decodable>(_ path: String, body: Body) async throws
    -> Reply
  {
    let data = try await Task.detached(priority: .userInitiated) {
      try JSONEncoder().encode(body)
    }.value
    return try await read(path, body: data)
  }
  func read<T: Decodable>(_ path: String, body: Data? = nil) async throws -> T {
    let bytes = try await request(path, body: body)
    return try JSONDecoder().decode(T.self, from: bytes)
  }
  func write(_ path: String, _ fields: [String: String]) async throws {
    _ = try await request(path, body: JSONEncoder().encode(fields))
  }
  func request(_ path: String, body: Data? = nil) async throws -> Data {
    guard path.hasPrefix("/"),
      let url = URL(string: "https://" + computer.address + path),
      url.scheme == "https", let host = url.host, let port = url.port,
      "\(host):\(port)" == computer.address
    else {
      throw Notice("电脑地址无效")
    }
    var req = URLRequest(url: url)
    if let body {
      req.httpMethod = "POST"
      req.httpBody = body
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    if !computer.token.isEmpty {
      req.setValue("Bearer " + computer.token, forHTTPHeaderField: "Authorization")
    }
    let (bytes, response) = try await session.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw Notice("没有收到电脑响应。") }
    if http.statusCode == 401 {
      throw Notice(path == "/pair" ? "配对信息已失效，请在电脑上重新生成。" : "访问已撤销，请移除此电脑并重新配对。")
    }
    if http.statusCode == 403 { throw Notice("请在电脑的「设置 → 手机连接」中检查授权并确认已更新桌面端。") }
    if http.statusCode != 200 {
      let error = try? JSONDecoder().decode([String: String].self, from: bytes)
      throw Notice(error?["error"] ?? "电脑未接受请求，请检查连接和权限。")
    }
    return bytes
  }
}
