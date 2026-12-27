import SwiftUI

enum ProjectAction: String, Identifiable {
  case open = "打开项目"
  case create = "新建项目"
  var id: Self { self }
}
struct ProjectActions: View {
  @Binding var action: ProjectAction?
  var body: some View {
    Button(tr("打开项目")) { action = .open }
    Button(tr("新建项目")) { action = .create }
  }
}
extension Snapshot {
  func projectName(_ item: Project) -> String {
    projects.contains(where: { $0.id != item.id && $0.name == item.name }) ? item.path : item.name
  }
}

struct ProjectRows: View {
  let data: Snapshot
  var body: some View {
    ForEach(data.projects) { project in
      NavigationLink(value: Screen.project(project.id)) {
        HStack(spacing: Deernova.space3) {
          Image(systemName: "folder").font(.body).foregroundStyle(.inkSecondary)
            .accessibilityHidden(true)
          Text(data.projectName(project)).lineLimit(1).truncationMode(.middle)
          Spacer(minLength: 0)
          if project.running == true {
            Image(systemName: "apple.terminal").font(.footnote).foregroundStyle(.inkSecondary)
              .accessibilityLabel(tr("运行中"))
          }
          if project.total > 0 {
            Text("\(project.active)/\(project.total)").font(.footnote.monospacedDigit())
              .foregroundStyle(.inkSecondary)
              .accessibilityLabel(tr("%@ 个活跃，共 %@ 个目标", project.active, project.total))
          }
        }.frame(maxWidth: .infinity, minHeight: Deernova.hitMin, alignment: .leading).contentShape(
          .rect)
      }.listRowInsets(
        EdgeInsets(top: 0, leading: Deernova.pageMargin, bottom: 0, trailing: Deernova.pageMargin)
      ).listRowBackground(Color.clear)
    }
  }
}
