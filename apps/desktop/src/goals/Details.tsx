import { tr, useLanguage } from "../i18n";
import { useMemo, useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { turnPreview, turnSnippet, turnStatus } from "./Turn";
import { goalStateOf } from "./goalState";
import { useMutation } from "@tanstack/react-query";
import { api, type Entry, type Goal, type ExecutionTurn } from "../api";
import { AttachmentList } from "./attachments";
import {
	AgentMark,
	agentName,
	Button,
	Clamp,
	date,
	formatDuration,
	Icon,
	Loader,
	Problem,
	Sheet,
	Text,
	Tip,
} from "../ui";

let cachedLocale = "";
let cachedClock: Intl.DateTimeFormat;
let cachedDay: Intl.DateTimeFormat;
let cachedFullDate: Intl.DateTimeFormat;

function dayFormatters(locale: string) {
	if (cachedLocale !== locale) {
		cachedLocale = locale;
		cachedClock = new Intl.DateTimeFormat(locale, {
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		cachedDay = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
		cachedFullDate = new Intl.DateTimeFormat(locale, {
			year: "numeric",
			month: "short",
			day: "numeric",
		});
	}
	return { clock: cachedClock, day: cachedDay, fullDate: cachedFullDate };
}

function groupByDay(turns: ExecutionTurn[], locale: string) {
	const currentYear = new Date().getFullYear();
	const { clock, day, fullDate } = dayFormatters(locale);
	const records = turns.map((turn) => {
		const at = new Date(turn.started);
		return { turn, at, time: clock.format(at) };
	});
	records.sort((a, b) => b.at.getTime() - a.at.getTime() || b.turn.turn - a.turn.turn);
	const days = new Map<string, typeof records>();
	for (const record of records) {
		const label = (record.at.getFullYear() === currentYear ? day : fullDate).format(record.at);
		const group = days.get(label);
		if (group) group.push(record);
		else days.set(label, [record]);
	}
	return days;
}

function reminderSummary(goal: Goal) {
	const archived = goal.status === "archived";
	const active = goal.status === "active";
	const running = active && !!goal.busy;
	const scheduled = active && (goal.next > 0 || running);
	const reminder = archived
		? tr("提醒已停止")
		: running
			? tr("本轮结束后计时")
			: active && goal.next > 0
				? tr("下次 %@", date(goal.next, true))
				: active && !goal.session
					? tr("执行后开始提醒")
					: tr("提醒已暂停");
	return { scheduled, reminder };
}

export function Details({
	back,
	tools,
	goal: g,
	installed,
	manage,
	edit,
	comments,
	turns,
	showComments,
	onShowCommentsChange,
	view,
	onDeleted,
}: {
	back: ReactNode;
	tools: ReactNode;
	goal: Goal;
	installed: boolean;
	manage: () => void;
	edit: () => void;
	comments: Entry[];
	turns: ExecutionTurn[];
	showComments: boolean;
	onShowCommentsChange: (next: boolean) => void;
	view: (id: string) => void;
	onDeleted: () => void;
}) {
	const lang = useLanguage();
	const [confirmDelete, setConfirmDelete] = useState(false);
	const counts = useMemo(() => {
		const map = new Map<string, number>();
		for (const c of comments) {
			if (c.turnId) map.set(c.turnId, (map.get(c.turnId) ?? 0) + 1);
		}
		return map;
	}, [comments]);
	const commentTurns = useMemo(() => turns.filter((t) => t.source === "comment"), [turns]);
	const visibleTurns = useMemo(
		() => (showComments ? turns : turns.filter((t) => t.source !== "comment")),
		[turns, showComments],
	);
	const groupedDays = useMemo(
		() => Array.from(groupByDay(visibleTurns, lang)),
		[visibleTurns, lang],
	);
	const change = useMutation({
		mutationFn: (action: string) => api("/goals/" + action, { id: g.id }),
		onSuccess: (_, action) => {
			if (action === "delete") {
				setConfirmDelete(false);
				onDeleted();
			}
		},
	});
	const archived = g.status === "archived";
	const active = g.status === "active";
	const configure = !archived && !g.busy && !installed;
	const action = archived ? "unarchive" : g.busy ? "pause" : "start";
	const actionTip = archived
		? tr("取消归档")
		: g.busy
			? g.minutes > 0
				? tr("停止本轮并暂停提醒")
				: tr("停止本轮")
			: configure
				? tr("前往设置")
				: active
					? tr("立即运行")
					: !g.session
						? tr("开始")
						: tr("恢复");
	const actionShort = archived
		? tr("取消归档")
		: g.busy
			? tr("停止")
			: configure
				? tr("前往设置")
				: active
					? tr("立即运行")
					: !g.session
						? tr("开始")
						: tr("恢复");
	const actionIcon = archived ? "undo" : g.busy ? "stop" : configure ? "settings" : "play";
	const { scheduled, reminder } = reminderSummary(g);
	const { state, label: stateLabel } = goalStateOf(g);
	const model = g.execution?.options?.model;
	const permit = useMutation({
		mutationFn: (option: string) =>
			api("/permission", { id: g.id, request: g.approval?.id, option }),
	});
	const errorMessage = change.error || g.error;
	return (
		<>
			<header data-tauri-drag-region="deep">
				{back}
				<div className="goalHeadingTitle">
					<h1 className="goalTitle clip" title={g.title}>
						{g.title}
					</h1>
					<span
						className="headerStatus"
						data-status={state}
						role={state === "running" || state === "waiting" ? "status" : undefined}
					>
						{state === "running" ? <Loader /> : <i className="statusDot" aria-hidden="true" />}
						{stateLabel}
					</span>
				</div>
				<div className="actions goalContext">
					<div className="actions goalControls">
						<Button
							type="button"
							className={
								"goalAction " + (!archived && !g.session && !configure ? "primary" : "secondary")
							}
							data-action={g.busy ? "stop" : action}
							tip={actionTip}
							aria-label={actionTip}
							busy={change.isPending && change.variables === action}
							disabled={change.isPending}
							onClick={() => (configure ? manage() : change.mutate(action))}
						>
							<Icon name={actionIcon} />
							<span className="goalActionLabel">{actionShort}</span>
						</Button>
						<Menu.Root>
							<Tip label={tr("目标操作")}>
								<Menu.Trigger
									className="icon"
									aria-label={tr("目标操作")}
									disabled={change.isPending}
								>
									<Icon name="more" />
								</Menu.Trigger>
							</Tip>
							<Menu.Portal>
								<Menu.Positioner className="over" sideOffset={4} align="end">
									<Menu.Popup className="menu goalMenu" aria-label={tr("目标操作")}>
										{!archived && (
											<Menu.Item className="option" onClick={edit}>
												<Icon name="edit" />
												{tr("编辑目标")}
											</Menu.Item>
										)}
										{active && !g.busy && (
											<Menu.Item className="option" onClick={() => change.mutate("pause")}>
												<Icon name="pause" />
												{tr("暂停提醒")}
											</Menu.Item>
										)}
										{!archived && g.status === "resting" && installed && (
											<Menu.Item className="option" onClick={() => change.mutate("start")}>
												<Icon name="play" />
												{tr("恢复")}
											</Menu.Item>
										)}
										{archived ? (
											<Menu.Item className="option" onClick={() => change.mutate("unarchive")}>
												<Icon name="undo" />
												{tr("取消归档")}
											</Menu.Item>
										) : (
											<>
												<Menu.Separator />
												<Menu.Item className="option" onClick={() => change.mutate("archive")}>
													<Icon name="history" />
													{tr("归档")}
												</Menu.Item>
											</>
										)}
										<Menu.Separator />
										<Menu.Item
											className="option dangerOption"
											onClick={() => setConfirmDelete(true)}
										>
											<Icon name="trash" />
											{tr("删除目标")}
										</Menu.Item>
									</Menu.Popup>
								</Menu.Positioner>
							</Menu.Portal>
						</Menu.Root>
					</div>
					<span className="toolbarDivider" aria-hidden="true" />
				</div>
				{tools}
			</header>
			<article className="scroll" aria-label={tr("目标详情")}>
				<div className="paper">
					<section className="goalSummary">
						<Clamp
							watch={g.prompt}
							wrapperClassName="goalPromptWrap"
							contentClassName="goalPrompt"
							toggleClassName="inlineToggle"
							showChevron={false}
						>
							<Text body={g.prompt} />
						</Clamp>
						{!!g.attachments?.length && <AttachmentList items={g.attachments} />}
						<div className="goalFootnote">
							<span className="metaItem">
								<AgentMark name={g.agent} />
								<span>{model ? agentName(g.agent) + " / " + model : agentName(g.agent)}</span>
							</span>
							{!archived && g.minutes > 0 && (
								<button
									type="button"
									className={"metaLink" + (scheduled ? "" : " muted")}
									title={tr("编辑目标")}
									onClick={edit}
								>
									<Icon name="bell" />
									{tr("每 %@ 分钟", g.minutes)}
									{lang === "en" ? ", " : "，"}
									{reminder}
								</button>
							)}
						</div>
					</section>
					{errorMessage && (
						<section className="errorNotice" role="alert">
							<Icon name="error" />
							<Problem error={errorMessage} />
							{!archived && !g.busy && installed && (
								<Button
									type="button"
									className="inlineLink"
									busy={change.isPending && change.variables === "start"}
									disabled={change.isPending}
									onClick={() => change.mutate("start")}
								>
									<Icon name="regenerate" />
									{tr("重试")}
								</Button>
							)}
							{g.error && (!installed || /设置|登录|安装|受管/.test(g.error)) && (
								<button type="button" className="inlineLink" onClick={manage}>
									{tr("前往设置")}
								</button>
							)}
						</section>
					)}
					{g.approval && (
						<section className="permission">
							<div className="actions permissionHeading">
								<i className="statusDot" data-status="waiting" aria-hidden="true" />
								<h3>{tr("请求授权")}</h3>
							</div>
							<pre tabIndex={0} role="region" aria-label={tr("授权请求内容")}>
								{g.approval.title}
							</pre>
							<div className="actions">
								{g.approval.options.map((o) => (
									<Button
										busy={permit.isPending && permit.variables === o.optionId}
										className={o.kind === "allow_once" ? "primary" : "secondary"}
										key={o.optionId}
										disabled={permit.isPending}
										onClick={() => permit.mutate(o.optionId)}
									>
										{o.kind === "allow_once"
											? tr("仅允许这次")
											: o.kind === "reject_once"
												? tr("拒绝这次")
												: o.name}
									</Button>
								))}
							</div>
							<Problem error={permit.error} />
						</section>
					)}

					<section className="records" aria-label={tr("执行记录")}>
						{commentTurns.length > 0 && (
							<div className="recordsBar">
								<span className="recordsTitle">{tr("执行记录")}</span>
								<button
									type="button"
									className="recordsFilter push"
									aria-pressed={showComments}
									onClick={() => onShowCommentsChange(!showComments)}
								>
									<Icon name="comment" />
									{tr("含评论")} ({commentTurns.length})
								</button>
							</div>
						)}
						{!visibleTurns.length && (
							<p className="recordsQuiet muted">
								{commentTurns.length > 0 ? (
									<>
										{tr("暂无目标推进记录")}
										<button
											type="button"
											className="inlineLink"
											onClick={() => onShowCommentsChange(true)}
										>
											{tr("显示 %@ 条评论执行", commentTurns.length)}
										</button>
									</>
								) : (
									tr("暂无执行记录")
								)}
							</p>
						)}
						{groupedDays.map(([day, rows]) => (
							<section key={day} className="turnDay" aria-label={day}>
								<h2>{day}</h2>
								{rows.map(({ turn: p, at, time }) => {
									const count = counts.get(p.id) ?? 0;
									const title = turnPreview(p);
									const snippet = turnSnippet(p, title);
									const waiting = p.status === "in_progress" && !!g.approval;
									const showState = p.status !== "completed";
									const elapsed =
										p.ended != null && p.ended > p.started
											? formatDuration(p.ended - p.started)
											: "";
									return (
										<button
											key={p.id}
											id={"row-" + p.id}
											className="turnRow"
											onClick={() => view(p.id)}
										>
											<span className="turnNum">#{p.turn}</span>
											<span className="turnMain">
												<span className="turnLine">
													<span className="clip turnPreview" title={title}>
														{title}
													</span>
													<span className="turnMeta">
														{p.source === "comment" && (
															<span className="turnSourceMark" title={tr("评论触发")}>
																<Icon name="comment" />
															</span>
														)}
														{showState && (
															<span
																className="turnState"
																data-status={waiting ? "waiting" : p.status}
																role={p.status === "in_progress" ? "status" : undefined}
															>
																{p.status === "in_progress" && !waiting ? (
																	<Loader />
																) : (
																	<i className="statusDot" aria-hidden="true" />
																)}
																{waiting ? tr("等待授权") : turnStatus(p)}
															</span>
														)}
														{p.callCount > 0 && <span>{tr("%@ 次调用", p.callCount)}</span>}
														{elapsed && <span>{elapsed}</span>}
														{count > 0 && (
															<span className="turnComments" aria-label={tr("%@ 条评论", count)}>
																<Icon name="comment" />
																{count}
															</span>
														)}
														<time dateTime={at.toISOString()}>{time}</time>
													</span>
												</span>
												{snippet && (
													<span
														className="clip turnSnippet"
														data-error={snippet.error || undefined}
													>
														{snippet.text}
													</span>
												)}
											</span>
										</button>
									);
								})}
							</section>
						))}
					</section>
				</div>
			</article>
			{confirmDelete && (
				<Sheet title={tr("删除目标")} close={() => setConfirmDelete(false)}>
					<div className="fields">
						<p className="muted">{tr("删除后将永久清除该目标的全部执行记录和评论，无法恢复。")}</p>
						<Problem error={change.error} />
						<footer>
							<Button
								type="button"
								className="secondary"
								disabled={change.isPending}
								onClick={() => setConfirmDelete(false)}
							>
								{tr("取消")}
							</Button>
							<Button
								type="button"
								className="danger"
								busy={change.isPending && change.variables === "delete"}
								disabled={change.isPending}
								onClick={() => change.mutate("delete")}
							>
								{tr("确认删除")}
							</Button>
						</footer>
					</div>
				</Sheet>
			)}
		</>
	);
}
