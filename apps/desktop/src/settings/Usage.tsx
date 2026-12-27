import { tr, language } from "../i18n";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Project } from "../api";
import { AgentMark, agentName, Button, formatDuration, Icon, Loader, Problem, Reveal } from "../ui";

type Totals = {
	turns: number;
	elapsedMs: number;
	timed: number;
	tokens: number;
	reported: number;
};
type GoalUsage = Totals & {
	id: string;
	project: string;
	title: string;
	agent: string;
	running?: boolean;
};
const metrics = [
	["count", "目标数"],
	["turns", "轮次"],
	["elapsedMs", "运行时长"],
	["tokens", "Token"],
] as const;
type Metric = (typeof metrics)[number][0];

function summarize(goals: GoalUsage[]) {
	const total = {
		count: goals.length,
		turns: 0,
		elapsedMs: 0,
		timed: 0,
		tokens: 0,
		reported: 0,
	};
	for (const g of goals) {
		total.turns += g.turns;
		total.elapsedMs += g.elapsedMs;
		total.timed += g.timed;
		total.tokens += g.tokens;
		total.reported += g.reported;
	}
	return total;
}

function numberText(n: number, exact: boolean) {
	if (exact || n < 1_000_000) return n.toLocaleString(language);
	if (language === "en")
		return n >= 1_000_000_000
			? Math.floor(n / 10_000_000) / 100 + "B"
			: Math.floor(n / 10_000) / 100 + "M";
	// Round down so a partial total remains a lower bound.
	if (n < 100_000_000) return Math.floor(n / 100) / 100 + " 万";
	return Math.floor(n / 1_000_000) / 100 + " 亿";
}

function format(t: Totals & { count?: number }, metric: Metric, exact = false) {
	if (metric === "count") return t.count?.toLocaleString(language);
	const known = metric === "tokens" ? t.reported : metric === "elapsedMs" ? t.timed : t.turns;
	const partial = known < t.turns;
	if (!known && partial) return "—";
	const n = t[metric];
	if (metric === "elapsedMs" && partial && n < 1000) return "—";
	const value =
		metric === "elapsedMs"
			? known
				? formatDuration(n, true)
				: tr("%@ 秒", 0)
			: numberText(n, exact);
	return (partial ? "≥ " : "") + value;
}

export function Usage({ projects, active }: { projects: Project[]; active: boolean }) {
	const [metric, setMetric] = useState<Metric>("count");
	const [expanded, expand] = useState(projects.length === 1 ? projects[0].id : "");
	const usage = useQuery({
		queryKey: ["usage"],
		enabled: active,
		queryFn: () => api<GoalUsage[]>("/usage"),
		refetchInterval: (query) => (query.state.data?.some((g) => g.running) ? 2000 : false),
	});
	const goals = usage.data ?? [];
	const total = summarize(goals);
	const grouped = new Map<string, GoalUsage[]>();
	for (const goal of goals) {
		const items = grouped.get(goal.project);
		if (items) items.push(goal);
		else grouped.set(goal.project, [goal]);
	}
	const rows = projects
		.map((p) => {
			const items = grouped.get(p.id) ?? [];
			return { ...p, items, stats: summarize(items) };
		})
		.sort((a, b) => b.stats[metric] - a.stats[metric]);
	const peak = rows[0]?.stats[metric] || 1;
	return (
		<div className="usage">
			{usage.isError ? (
				<div className="actions">
					<Problem error={usage.error} />
					<Button busy={usage.isFetching} onClick={() => usage.refetch()}>
						{tr("重试")}
					</Button>
				</div>
			) : usage.isPending ? (
				<div className="usageSkeleton" aria-busy="true" aria-label={tr("正在加载统计")}>
					<span />
					<span />
					<span />
				</div>
			) : !goals.length ? (
				<div className="usageEmpty">
					<Icon name="board" />
					<h2>{tr("暂无统计数据")}</h2>
					<p className="muted">{tr("创建目标后，可按项目查看轮次、运行时长和 Token 用量。")}</p>
				</div>
			) : (
				<>
					<div className="usageMetrics" role="group" aria-label={tr("按指标比较项目")}>
						{metrics.map(([key, label]) => (
							<button key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
								<span>{tr(label)}</span>
								<strong title={format(total, key, true)}>{format(total, key)}</strong>
							</button>
						))}
					</div>
					<ul className="usageProjects">
						{rows.map((p) => {
							const open = expanded === p.id;
							const value = format(p.stats, metric);
							return (
								<li key={p.id}>
									<button
										className="usageProject"
										aria-expanded={open}
										onClick={() => expand(open ? "" : p.id)}
										title={p.path}
									>
										<Icon name="chevron-right" />
										<span className="clip">{p.name}</span>
										<span
											className="usageTrack"
											aria-hidden
											style={{
												visibility: value === "—" || !p.stats[metric] ? "hidden" : "visible",
											}}
										>
											<span style={{ transform: "scaleX(" + p.stats[metric] / peak + ")" }} />
										</span>
										<span title={format(p.stats, metric, true)}>{value}</span>
									</button>
									<Reveal open={open}>
										{p.items.length ? (
											<div className="usageDetails">
												<div className="usageLabels muted">
													<span>{tr("目标")}</span>
													<span>{tr("轮次")}</span>
													<span>{tr("运行时长")}</span>
													<span>{tr("Token")}</span>
												</div>
												{p.items.map((g) => (
													<div className="usageGoal" key={g.id}>
														<span className="actions" title={agentName(g.agent) + " / " + g.title}>
															<AgentMark name={g.agent} />
															<span className="clip">{g.title}</span>
															{g.running && (
																<span className="active" aria-label={tr("运行中")}>
																	<Loader />
																</span>
															)}
														</span>
														{metrics.slice(1).map(([key, label]) => (
															<span key={key} title={format(g, key, true)}>
																<span className="usageUnit">{tr(label)} </span>
																{format(g, key)}
															</span>
														))}
													</div>
												))}
											</div>
										) : (
											<p className="muted usageDetails">{tr("这个项目还没有目标")}</p>
										)}
									</Reveal>
								</li>
							);
						})}
					</ul>
					<p className="muted usageNote">
						{tr("每次向 Agent 发送提示词计一轮，时长按各轮累加。Token 以 Agent 回传为准。")}
					</p>
					{(total.reported < total.turns || total.timed < total.turns) && (
						<p className="muted">{tr("— 表示暂无数据，≥ 表示仅统计了部分轮次。")}</p>
					)}
				</>
			)}
		</div>
	);
}
