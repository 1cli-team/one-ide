import SwiftUI

struct Command: Decodable, Identifiable {
  let id, operation, module: String
  let interactive: Bool
  var title: String {
    operation.isEmpty ? id : "one run " + operation + (module.isEmpty ? "" : " -p " + module)
  }
}
struct Run: Decodable, Identifiable, Equatable {
  let id, status, output: String
  let started, exitCode: Int
  var failed: Bool { status == "failed" }
  var active: Bool { status == "running" || status == "stopping" }
  @MainActor var label: String {
    if failed { return tr("失败，退出码 %@", exitCode) }
    return [
      "running": tr("运行中"), "stopping": tr("正在停止"), "completed": tr("已完成"), "stopped": tr("已停止"),
    ][status]
      ?? status
  }
}
@MainActor @Observable final class Commands {
  var tasks: [Command]?
  var runs: [String: Run] = [:]
  var pending: Set<String> = []
  var problem: [String: String] = [:]
  var issue: String?
  var pollError: String?
  private var revision = 0
  var shortcut: Command? {
    for op in ["dev", "start"] {
      if let quick = tasks?.first(where: {
        $0.module.isEmpty && $0.operation == op && !$0.interactive
      }) {
        return quick
      }
    }
    return nil
  }
  var groups: [String] {
    let first = shortcut?.id
    return Set((tasks ?? []).filter { $0.id != first }.map(\.module)).sorted()
  }
  func has(_ task: Command) -> Bool { tasks?.contains { $0.id == task.id } == true }
  var removed: [Command] {
    runs.values.filter { run in tasks?.contains(where: { $0.id == run.id }) != true }
      .sorted { $0.started > $1.started }.map {
        Command(id: $0.id, operation: "", module: "", interactive: false)
      }
  }
  func load(_ api: API, _ project: String) async {
    do {
      let result: [Command]? = try await api.get("/projects/tasks", query: ["project": project])
      guard !Task.isCancelled else { return }
      tasks = result
      issue = nil
    } catch {
      if !Task.isCancelled {
        issue = error.localizedDescription
        tasks = nil
      }
    }
  }
  func poll(_ api: API, _ project: String) async {
    revision += 1
    let ticket = revision
    do {
      let rows: [Run] = try await api.get("/projects/runs", query: ["project": project])
      guard !Task.isCancelled, ticket == revision else { return }
      let next = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
      if runs != next { runs = next }
      pollError = nil
    } catch {
      if !Task.isCancelled && ticket == revision { pollError = error.localizedDescription }
    }
  }
  func perform(_ cmd: Command, stop: Bool, board: Board, project: String) async {
    guard pending.insert(cmd.id).inserted else { return }
    defer { pending.remove(cmd.id) }
    problem[cmd.id] = nil
    do {
      try await board.api.write(
        stop ? "/projects/stop" : "/projects/run", ["project": project, "id": cmd.id])
    } catch { problem[cmd.id] = error.localizedDescription }
    await poll(board.api, project)
    await board.refresh()
  }
}
struct CommandLog: View {
  let command: Command
  let terminal: Commands
  let board: Board
  let project: Project
  var run: Run? { terminal.runs[command.id] }
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: Deernova.space3) {
        Text(command.title).font(.body.monospaced()).textSelection(.enabled)
        if let run {
          HStack {
            Text(run.label).foregroundStyle(run.failed ? .danger : .inkSecondary)
            Spacer()
            Text(formatTimestamp(Date(timeIntervalSince1970: Double(run.started) / 1000)))
              .monospacedDigit()
          }.font(.footnote)
        }
        if let error = terminal.problem[command.id] ?? terminal.pollError ?? board.issue {
          Text(error).foregroundStyle(.danger)
        }
        if command.interactive { Text(tr("交互式命令需要在电脑终端运行。")) }
        Text(run?.output.isEmpty == false ? (run?.output ?? "") : tr("暂无输出")).font(
          .footnote.monospaced()
        ).textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading).padding(Deernova.space3).background(
            .surfaceSunken, in: RoundedRectangle(cornerRadius: Deernova.fieldRadius))
      }.padding(Deernova.pageMargin)
    }.navigationTitle(tr("运行日志")).navigationBarTitleDisplayMode(.inline)
      .refreshable { await terminal.poll(board.api, project.id) }
      .safeAreaInset(edge: .bottom) {
        if run?.active == true || (terminal.has(command) && !command.interactive) {
          let stop = run?.active == true
          Button {
            Task { await terminal.perform(command, stop: stop, board: board, project: project.id) }
          } label: {
            Text(stop ? tr("停止命令") : tr("运行命令")).frame(maxWidth: .infinity)
          }
          .buttonStyle(.borderedProminent).foregroundStyle(.onAccent).controlSize(.large)
          .disabled(
            run?.status == "stopping" || terminal.pending.contains(command.id)
          )
          .padding(Deernova.pageMargin).background(.surface)
        }
      }
  }
}
