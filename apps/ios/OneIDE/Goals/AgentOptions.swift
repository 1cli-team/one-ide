import SwiftUI

extension GoalForm {
  struct Field: Decodable, Identifiable {
    let id, name, category, current: String
    let values: [Choice]
    @MainActor var label: String {
      [
        "mode": tr("执行权限"), "model": tr("模型"), "thought_level": tr("思考强度"), "speed": tr("速度"),
        "collaboration_mode": tr("协作模式"),
      ][category] ?? name
    }
    struct Choice: Decodable {
      let value, name: String
      let description: String?
    }
    @MainActor func title(_ value: Choice) -> String {
      if Preferences.shared.language == .english {
        return value.name == "开启" ? "On" : value.name == "关闭" ? "Off" : value.name
      }
      let labels = [
        "mode": [
          "Read-only": "只读", "Workspace access": "工作区写入", "Auto review": "自动审查",
          "Full access": "完全访问", "Default": "默认", "Accept edits": "自动接受编辑",
          "Auto": "自动执行", "Plan": "规划", "Agent": "智能体", "Ask": "问答", "Build": "构建",
        ],
        "thought_level": [
          "Low": "低", "Medium": "中", "High": "高", "Xhigh": "极高", "Extra": "极高", "Max": "最大",
          "Ultra": "超高", "Persistent": "持续",
        ],
        "speed": ["Standard": "标准", "Fast": "快速"],
        "collaboration_mode": ["Default": "默认", "Plan": "规划"],
      ]
      return labels[category]?[value.name] ?? value.name
    }
    var advanced: Bool { !["mode", "model", "thought_level"].contains(category) }
  }
  struct Configuration: Decodable {
    let options: [Field]?
    let preview: Bool?
  }
}
