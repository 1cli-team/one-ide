import { tr, useLanguage } from "../i18n";
import {
	Component,
	createRef,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { turnPreview, turnStatus, type CommentTarget } from "./Turn";
import { OkrBoard } from "./OkrBoard";
import { goalStateOf } from "./goalState";
import { useMutation } from "@tanstack/react-query";
import { api, type Entry, type Goal, type ExecutionTurn } from "../api";
import { AttachmentList } from "./attachments";
import {
	AgentMark,
	agentName,
	Button,
	date,
	dayHeading,
	Icon,
	Loader,
	Problem,
	Sheet,
	Text,
	Tip,
} from "../ui";

export function turnDayKey(turn: ExecutionTurn, at = new Date(turn.started)) {
	const day = Number.isFinite(at.getTime())
		? `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`
		: "unknown";
	return turn.goal + "/" + day;
}

function groupByDay(turns: ExecutionTurn[], dayOpen: Record<string, boolean>, locale: string) {
	const clock = new Intl.DateTimeFormat(locale, { timeStyle: "medium", hourCycle: "h23" });
	const records = turns.map((turn) => ({ turn, at: new Date(turn.started) }));
	records.sort((a, b) => {
		const ta = Number.isFinite(a.at.getTime()) ? a.at.getTime() : 0;
		const tb = Number.isFinite(b.at.getTime()) ? b.at.getTime() : 0;
		return tb - ta || b.turn.turn - a.turn.turn;
	});
	const days = new Map<string, { key: string; label: string; rows: typeof records }>();
	for (const record of records) {
		const key = turnDayKey(record.turn, record.at);
		const group = days.get(key);
		if (group) group.rows.push(record);
		else days.set(key, { key, label: dayHeading(record.at), rows: [record] });
	}
	return Array.from(days.values(), ({ key, label, rows }, index) => {
		const expanded = dayOpen[key] ?? index === 0;
		return {
			key,
			label,
			expanded,
			total: rows.length,
			rows: expanded
				? rows.map(({ turn, at }) => {
						const valid = turn.started > 0 && Number.isFinite(at.getTime());
						return {
							turn,
							time: valid ? clock.format(at) : "",
							iso: valid ? at.toISOString() : undefined,
						};
					})
				: [],
		};
	});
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

function revealOkrRow(focus: Element) {
	const row = focus.closest(
		".okrResult, .okrNext, .okrDecision, .okrLead, .okrBriefHead, .okrAlert",
	);
	// The summary source sits in the heading, just above the progress it explains.
	if (row?.matches(".okrBriefHead") && row.nextElementSibling?.matches(".okrLead, .okrLeadText")) {
		row.nextElementSibling.scrollIntoView({ block: "nearest" });
	}
	row?.scrollIntoView({ block: "nearest" });
}

type ScrollProps = { goal: Goal; turns: ExecutionTurn[]; children: ReactNode };
type ReadingPosition = { row: Element; offset: number | null };

// Measure before React changes the board, while the reader's position is still known.
class DetailScroll extends Component<ScrollProps, unknown, ReadingPosition | null> {
	private article = createRef<HTMLElement>();

	getSnapshotBeforeUpdate(prev: ScrollProps) {
		const article = this.article.current;
		if (!article || (prev.goal === this.props.goal && prev.turns === this.props.turns)) return null;
		const viewport = article.getBoundingClientRect();
		const focus = document.activeElement;
		if (focus?.closest(".okrBoard") && article.contains(focus)) {
			const box = focus.getBoundingClientRect();
			if (box.bottom > viewport.top && box.top < viewport.bottom) {
				return prev.goal.okr !== this.props.goal.okr ? { row: focus, offset: null } : null;
			}
		}
		const history = article.querySelector(".records");
		if (!history || history.getBoundingClientRect().top > viewport.top) return null;
		// The comment overlay makes the article inert. Find the top row by layout,
		// without hit testing through the overlay or measuring every open turn.
		const rows = history.querySelectorAll(
			".recordsBar, .turnDay > summary, .turnDay[open] > .turnRow",
		);
		let low = 0;
		let high = rows.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (rows[mid].getBoundingClientRect().bottom <= viewport.top) low = mid + 1;
			else high = mid;
		}
		const row = rows[low];
		if (!row) return null;
		return { row, offset: row.getBoundingClientRect().top - viewport.top };
	}

	componentDidUpdate(_prev: ScrollProps, _state: unknown, position?: ReadingPosition | null) {
		const article = this.article.current;
		if (!article || !position || !article.contains(position.row)) return;
		const { row, offset } = position;
		if (offset === null) {
			if (row === document.activeElement) revealOkrRow(row);
		} else if (row.getClientRects().length) {
			article.scrollTop +=
				row.getBoundingClientRect().top - article.getBoundingClientRect().top - offset;
		}
	}

	render() {
		return (
			<article className="scroll" aria-label={tr("目标详情")} ref={this.article}>
				{this.props.children}
			</article>
		);
	}
}

export function Details({
	focusId,
	back,
	tools,
	goal: g,
	installed,
	manage,
	edit,
	comments,
	comment,
	turns,
	dayOpen: manualDays,
	onDayChange,
	showComments,
	onShowCommentsChange,
	view,
	onDeleted,
}: {
	focusId: string;
	back: ReactNode;
	tools: ReactNode;
	goal: Goal;
	installed: boolean;
	manage: () => void;
	edit: () => void;
	comments: Entry[];
	comment: (target: CommentTarget) => void;
	turns: ExecutionTurn[];
	dayOpen: Record<string, boolean>;
	onDayChange: (key: string, open: boolean) => void;
	showComments: boolean;
	onShowCommentsChange: (next: boolean) => void;
	view: (id: string, sourceId?: string) => void;
	onDeleted: () => void;
}) {
	const lang = useLanguage();
	const [infoOverride, setInfoOverride] = useState<boolean>();
	const showInfo = infoOverride ?? (!turns.length && !g.okr?.summary && !g.okr?.keyResults.length);
	const [confirmDelete, setConfirmDelete] = useState(false);
	useLayoutEffect(() => {
		if (!focusId) return;
		// The first structured results replace a legacy summary and its source button.
		const source =
			document.getElementById(focusId) ??
			(focusId.startsWith("okr-source-")
				? document.querySelector<HTMLElement>(".okrBoard h2")
				: null);
		source?.focus();
		if (source) revealOkrRow(source);
	}, [focusId]);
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
	const history = useRef<HTMLElement>(null);
	const [readingDays, setReadingDays] = useState<Record<string, boolean>>({});
	const dayOpen = useMemo(() => ({ ...readingDays, ...manualDays }), [readingDays, manualDays]);
	const groupedDays = useMemo(
		() => groupByDay(visibleTurns, dayOpen, lang),
		[visibleTurns, dayOpen, lang],
	);
	const latestDay = groupedDays[0]?.key;
	useLayoutEffect(() => {
		const section = history.current;
		const latest = section?.querySelector(".turnDay");
		if (!section || !latest || !latestDay) return;
		// The first turn of a new day must not unmount the rows being read.
		// Once the reader leaves history, only manual choices survive.
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (entry.target === section && !entry.isIntersecting) {
						setReadingDays((days) => (Object.keys(days).length ? {} : days));
					} else if (
						entry.target === latest &&
						entry.isIntersecting &&
						latest.hasAttribute("open")
					) {
						setReadingDays((days) => (days[latestDay] ? days : { ...days, [latestDay]: true }));
					}
				}
			},
			{ root: section.closest(".scroll") },
		);
		observer.observe(section);
		observer.observe(latest);
		return () => observer.disconnect();
	}, [latestDay]);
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
			<DetailScroll goal={g} turns={turns}>
				<div className="paper">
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
						<section className="permission" key={g.approval.id}>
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

					<section className="goalSummary">
						<div className="goalFootnote">
							<button
								type="button"
								className="goalInfoToggle"
								aria-expanded={showInfo}
								onClick={() => setInfoOverride(!showInfo)}
							>
								<Icon name="chevron-down" />
								{tr("目标信息")}
							</button>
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
						{showInfo && (
							<>
								<div className="goalPrompt">
									<Text body={g.prompt} />
								</div>
								{!!g.attachments?.length && <AttachmentList items={g.attachments} />}
							</>
						)}
					</section>
					<OkrBoard goal={g} turns={turns} comments={comments} comment={comment} view={view} />
					<section className="records" ref={history} aria-label={tr("执行历史")}>
						<div className="recordsBar">
							<h2 className="recordsTitle">{tr("执行历史")}</h2>
							{commentTurns.length > 0 && (
								<button
									type="button"
									className="recordsFilter push"
									aria-pressed={showComments}
									onClick={() => onShowCommentsChange(!showComments)}
								>
									<Icon name="comment" />
									{tr("含评论")} ({commentTurns.length})
								</button>
							)}
						</div>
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
						{groupedDays.map(({ key, label, expanded, total, rows }) => (
							<details
								key={key}
								className="turnDay"
								open={expanded}
								onToggle={(e) => {
									const next = e.currentTarget.open;
									if (next !== expanded) onDayChange(key, next);
								}}
							>
								<summary>
									<Icon name="chevron-down" />
									{label}
									<span>{tr("%@ 轮", total)}</span>
								</summary>
								{rows.map(({ turn: p, time, iso }) => {
									const count = counts.get(p.id) ?? 0;
									const title = turnPreview(p);
									const waiting = p.status === "in_progress" && !!g.approval;
									const showState = p.status !== "completed";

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
															<span
																className="turnSourceMark"
																title={tr("评论触发")}
																role="img"
																aria-label={tr("评论触发")}
															>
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
														{count > 0 && (
															<span className="turnComments" aria-label={tr("%@ 条评论", count)}>
																<Icon name="comment" />
																{count}
															</span>
														)}
														<time dateTime={iso}>{time}</time>
													</span>
												</span>
											</span>
										</button>
									);
								})}
							</details>
						))}
					</section>
				</div>
			</DetailScroll>
			{confirmDelete && (
				<Sheet title={tr("删除目标")} close={() => setConfirmDelete(false)}>
					<div className="fields">
						<p className="muted">{tr("删除后将永久清除该目标的全部执行记录和评论，无法恢复。")}</p>
						<Problem error={change.variables === "delete" ? change.error : undefined} />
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
