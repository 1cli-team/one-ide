import { useState } from "react";
import { tr } from "../i18n";
import type { Goal, Project } from "../api";
import { goalStateOf } from "../goals/goalState";
import { Action, AgentMark, Icon, Loader, agentName, date, isoTime } from "../ui";

export function ProjectList({
	projects,
	current,
	select,
}: {
	projects: Project[];
	current: string;
	select: (id: string) => void;
}) {
	const counts = new Map<string, number>();
	for (const p of projects) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
	return (
		<nav className="scroll padded" aria-label={tr("项目")}>
			{projects.map((p) => {
				const showPath = (counts.get(p.name) ?? 0) > 1;
				const totals = p.total ? tr("%@ 个活跃，共 %@ 个目标", p.active, p.total) : undefined;
				return (
					<button
						key={p.id}
						title={p.path}
						className={showPath ? "nav projectWithPath" : "nav"}
						aria-label={showPath ? [p.name, p.path, totals].filter(Boolean).join(", ") : undefined}
						aria-current={p.id === current}
						onClick={() => select(p.id)}
					>
						<Icon name="folder" />
						<span className="projectLabel">
							<bdi className="clip">{p.name}</bdi>
							{showPath && (
								<bdi className="projectLocation" dir="ltr">
									{p.path}
								</bdi>
							)}
						</span>
						{p.running && (
							<span title={tr("命令运行中")}>
								<Loader />
							</span>
						)}
						{totals && (
							<small className="push" title={totals}>
								{p.active}/{p.total}
							</small>
						)}
					</button>
				);
			})}
		</nav>
	);
}

export function Navigator({
	goals,
	project,
	inert,
	filesButton,
	goal,
	select,
	menu,
	create,
}: {
	goals: Goal[];
	project: Project;
	inert: boolean;
	filesButton: React.ReactNode;
	goal?: Goal;
	select: (id: string) => void;
	menu: React.ReactNode;
	create: () => void;
}) {
	const [viewingArchived, setViewingArchived] = useState(false);
	const createLabel = tr("新建目标");
	const projectTitle = (
		<span className="clip" title={project.path}>
			{project.name}
		</span>
	);
	if (!goals.length)
		return (
			<section className="first" inert={inert} aria-label={tr("目标列表")}>
				<header data-tauri-drag-region="deep">
					{menu}
					{projectTitle}
					<div className="push">{filesButton}</div>
				</header>
				<div className="scroll">
					<div className="empty">
						<Icon name="board" />
						<h1>{tr("这个项目还没有目标")}</h1>
						<button className="primary" onClick={create}>
							<Icon name="plus" />
							{createLabel}
						</button>
					</div>
				</div>
			</section>
		);

	const activeGoals = goals.filter((g) => g.status === "active");
	const restingGoals = goals.filter((g) => g.status === "resting");
	const archivedGoals = goals.filter((g) => g.status === "archived");

	function renderRow(g: Goal) {
		const archived = g.status === "archived";
		const { state, label: stateText } = goalStateOf(g);
		const created = tr("%@ 创建", date(g.created));
		const details = [g.title, agentName(g.agent), created, stateText];
		const model = g.execution?.options?.model;
		const meta: string[] = [agentName(g.agent)];
		if (model) meta.push(model);
		if (g.minutes > 0 && g.status === "active") meta.push(tr("每 %@ 分钟", g.minutes));
		return (
			<button
				key={g.id}
				className="nav goalRow"
				data-done={archived || g.status === "resting" ? "true" : undefined}
				aria-current={goal?.id === g.id}
				aria-label={details.join(", ")}
				title={details.join("\n")}
				onClick={() => select(g.id)}
			>
				<span className="completion" data-status={state} aria-hidden="true">
					{state === "waiting" ? (
						<Icon name="waiting" />
					) : state === "running" ? (
						<Loader />
					) : state === "failed" ? (
						<Icon name="error" />
					) : state === "resting" ? (
						<Icon name="pause" />
					) : state === "archived" ? (
						<Icon name="history" />
					) : null}
				</span>
				<span className="goalCopy">
					<span className="goalRowTop">
						<span className="clip goalName">{g.title}</span>
						<time dateTime={isoTime(g.created)}>{date(g.created)}</time>
					</span>
					<span className="goalRowMeta">
						<AgentMark name={g.agent} />
						<span className="clip">{meta.join(" / ")}</span>
					</span>
				</span>
			</button>
		);
	}

	return (
		<section className="navigator" inert={inert} aria-label={tr("目标列表")}>
			<header data-tauri-drag-region="deep">
				{viewingArchived ? (
					<button
						type="button"
						className="crumb"
						onClick={() => setViewingArchived(false)}
						aria-label={tr("返回目标列表")}
					>
						<Icon name="chevron-left" />
						<span className="clip">
							{tr("已归档")} ({archivedGoals.length})
						</span>
					</button>
				) : (
					<>
						{menu}
						{projectTitle}
					</>
				)}
				<div className="actions push">
					{!viewingArchived && <Action name="plus" label={createLabel} run={create} />}
					<span className="mobile">{filesButton}</span>
				</div>
			</header>
			<nav className="scroll padded goalList" aria-label={tr("项目目标")}>
				{viewingArchived ? (
					archivedGoals.length > 0 ? (
						archivedGoals.map(renderRow)
					) : (
						<div className="goalGroupEmpty">
							<p>{tr("暂无已归档目标")}</p>
						</div>
					)
				) : (
					<>
						{activeGoals.length > 0 && (
							<div className="goalSection">
								<div className="goalSectionTitle">
									<span>{tr("活跃")}</span>
									<span className="muted">{activeGoals.length}</span>
								</div>
								{activeGoals.map(renderRow)}
							</div>
						)}
						{restingGoals.length > 0 && (
							<div className="goalSection">
								<div className="goalSectionTitle">
									<span>{tr("已暂停")}</span>
									<span className="muted">{restingGoals.length}</span>
								</div>
								{restingGoals.map(renderRow)}
							</div>
						)}
						{activeGoals.length === 0 && restingGoals.length === 0 && (
							<div className="goalGroupEmpty">
								<p>{archivedGoals.length > 0 ? tr("暂无活跃目标") : tr("暂无目标")}</p>
								<button type="button" className="secondary" onClick={create}>
									<Icon name="plus" />
									{tr("新建目标")}
								</button>
							</div>
						)}
					</>
				)}
			</nav>
			{!viewingArchived && archivedGoals.length > 0 && (
				<div className="padded goalArchiveFooter">
					<button
						type="button"
						className="nav archiveDirRow"
						onClick={() => setViewingArchived(true)}
					>
						<Icon name="history" />
						<span>{tr("已归档")}</span>
						<small className="push">{archivedGoals.length}</small>
						<Icon name="chevron-right" />
					</button>
				</div>
			)}
		</section>
	);
}
