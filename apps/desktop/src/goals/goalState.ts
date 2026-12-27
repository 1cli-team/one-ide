import type { Goal } from "../api";
import { tr } from "../i18n";

export type GoalDisplayState = "waiting" | "running" | "archived" | "failed" | "active" | "resting";

export function goalStateOf(goal: Goal): { state: GoalDisplayState; label: string } {
	if (goal.approval) return { state: "waiting", label: tr("等待授权") };
	if (goal.busy) return { state: "running", label: tr("运行中") };
	if (goal.status === "archived") return { state: "archived", label: tr("已归档") };
	if (goal.error) {
		return {
			state: "failed",
			label: goal.status === "active" ? tr("上轮异常") : tr("失败"),
		};
	}
	if (goal.status === "active") return { state: "active", label: tr("空闲中") };
	return { state: "resting", label: tr("已暂停") };
}
