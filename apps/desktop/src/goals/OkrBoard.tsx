import type { Entry, ExecutionTurn, Goal, KeyResult, OkrTarget } from "../api";
import { language, tr } from "../i18n";
import { Action, Button, Icon } from "../ui";
import { useCommentDrafts } from "./CommentDrafts";
import type { CommentTarget } from "./Turn";

const conclusions = { progress: "进展", decision: "取舍", nextFocus: "下一步" } as const;
const statuses = { in_progress: "推进中", at_risk: "有风险", achieved: "已达标" } as const;

export function anchorId(target: OkrTarget) {
	return "okr-" + target.kind + "-" + target.key;
}
function measurement(result: KeyResult) {
	return result.target ? result.progress + " / " + result.target : result.progress;
}
function resultTarget(result: KeyResult): OkrTarget {
	return {
		kind: "keyResult",
		key: result.key,
		version: result.version,
		status: result.status,
		text: result.description + " — " + measurement(result),
	};
}
export function currentOkrTarget(board: Goal["okr"], target: OkrTarget) {
	if (target.kind === "keyResult") {
		const result = board?.keyResults.find((r) => r.key === target.key);
		return result && resultTarget(result);
	}
	const summary = board?.summary;
	if (summary?.[target.key]) {
		return { ...target, text: summary[target.key], version: summary.version };
	}
}
export function okrLabel(target: OkrTarget) {
	const label =
		target.kind === "summary" ? tr(conclusions[target.key]) : tr(statuses[target.status]);
	return label + (language === "en" ? " · " : "　") + target.text;
}

function latestSummary(turns: ExecutionTurn[]) {
	for (const t of turns) {
		if (t.source === "comment") continue;
		const last = [...(t.events ?? [])].reverse().find((e) => e.kind === "summary" && e.text.trim());
		if (last) return { turn: t.turn, text: last.text };
	}
}

function ClearedDraft({ id, comment }: { id: string; comment: (target: CommentTarget) => void }) {
	const [drafts] = useCommentDrafts();
	const draft = drafts[id];
	if (!draft || (!draft.body.trim() && !draft.files.length)) return null;
	const resume = draft.okrTarget ? { okrTarget: draft.okrTarget } : { detachedDraft: id };
	return (
		<button type="button" className="okrSource" onClick={() => comment({ turnId: "", ...resume })}>
			{tr("继续草稿")}
		</button>
	);
}

export function OkrBoard({
	goal,
	turns,
	comments,
	comment,
	view,
}: {
	goal: Goal;
	turns: ExecutionTurn[];
	comments: Entry[];
	comment: (target: CommentTarget) => void;
	view: (id: string, sourceId: string) => void;
}) {
	const [drafts] = useCommentDrafts();
	const board = goal.okr;
	const summary = board?.summary;
	const failures = board?.recentFailures;
	const results = board?.keyResults ?? [];
	const resultsFirst = !summary || board?.summaryNeedsReview;
	const risk = results.filter((r) => r.status === "at_risk").length;
	const met = results.filter((r) => r.status === "achieved").length;
	const counts = results.length > 0 && (
		<div className="okrCounts">
			{risk > 0 && (
				<span className="okrCountRisk">
					<i className="okrDot" aria-hidden="true" />
					{tr("%@ 项有风险", risk)}
				</span>
			)}
			<span className={met === results.length ? "okrCountDone" : undefined}>
				{tr("%@/%@ 已达标", met, results.length)}
			</span>
		</div>
	);
	const commentCounts = new Map<string, number>();
	for (const c of comments) {
		if (!c.okrTarget) continue;
		const id = anchorId(c.okrTarget);
		commentCounts.set(id, (commentCounts.get(id) ?? 0) + 1);
	}
	const hasDraft = (id: string) => {
		const d = drafts[id];
		return !!(d && (d.body.trim() || d.files.length));
	};
	const summaryTitle = board?.summaryNeedsReview ? tr("上次摘要") : tr("当前现状");
	const source = (number: number, key: string, subject?: string) => {
		const label = subject ? tr("%@，来源第 %@ 轮", subject, number) : tr("第 %@ 轮", number);
		const t = turns.find((t) => t.turn === number);
		const id = "okr-source-" + key;
		return (
			t && (
				<button
					id={id}
					type="button"
					className="okrSource"
					title={label}
					aria-label={label}
					onClick={() => view(t.id, id)}
				>
					#{number}
				</button>
			)
		);
	};
	const discuss = (target: OkrTarget) => {
		if (goal.status === "archived") return null;
		const count = commentCounts.get(anchorId(target)) ?? 0;
		const label = tr("评论 %@", target.text);
		if (count > 0) {
			return (
				<Button
					type="button"
					className="okrDiscuss linked"
					tip={label}
					aria-label={label}
					onClick={() => comment({ turnId: "", okrTarget: target })}
				>
					<Icon name="comment" />
					<span>{count}</span>
				</Button>
			);
		}
		return (
			<Action
				name="comment"
				className="okrDiscuss"
				label={label}
				run={() => comment({ turnId: "", okrTarget: target })}
			/>
		);
	};
	const previous = !summary && !results.length ? latestSummary(turns) : undefined;
	const unfinished = board?.unfinishedTurn;
	const pending = unfinished?.turn !== previous?.turn ? unfinished : undefined;
	if (!summary && !results.length && !previous && !failures && !pending) return null;
	const notice = (turn: number, title: string) => {
		// An empty retry splits the notice. Keep focus with the recorded work.
		const record = pending?.turn === turn ? pending : undefined;
		const key = record ? "unfinished" : "failure";
		const preview = record?.events.at(-1)?.text;
		const link = source(turn, key, title);
		return (
			<div key={key} className="okrAlert" role="status">
				{turn === failures?.turn && <Icon name="error" />}
				<span className="okrAlertText" aria-hidden={!!link}>
					{title}
				</span>
				{link}
				{preview && (
					<span className="clip" title={preview}>
						{preview}
					</span>
				)}
			</div>
		);
	};
	const summaryTarget = (key: "progress" | "decision" | "nextFocus"): OkrTarget | null =>
		summary ? { kind: "summary", key, version: summary.version, text: summary[key] } : null;
	const keepSlot = (target: OkrTarget | null) => {
		if (!target) return false;
		const id = anchorId(target);
		return !!(
			target.text ||
			(goal.status !== "archived" && hasDraft(id)) ||
			(commentCounts.get(id) ?? 0) > 0
		);
	};
	const progressTarget = summaryTarget("progress");
	const nextFocusTarget = summaryTarget("nextFocus");
	const decisionTarget = summaryTarget("decision");
	const showNextFocus = keepSlot(nextFocusTarget);
	const showDecision = keepSlot(decisionTarget);
	const showProgress =
		!!progressTarget && (keepSlot(progressTarget) || (!showNextFocus && !showDecision));

	return (
		<section className="okrBoard" aria-label={tr("当前现状")}>
			{failures &&
				notice(
					failures.turn,
					failures.count === 1 ? tr("最近一次推进失败") : tr("连续 %@ 轮推进失败", failures.count),
				)}
			{pending &&
				pending.turn !== failures?.turn &&
				notice(
					pending.turn,
					pending.status === "interrupted" ? tr("中断前的记录") : tr("失败前的记录"),
				)}
			{previous && (
				<section className="okrCard">
					<div className="okrCardHeader">
						<h2 tabIndex={-1}>{tr("最近一次总结")}</h2>
						<div className="okrCardMeta">{source(previous.turn, "legacy", tr("最近一次总结"))}</div>
					</div>
					<p className="okrLeadText">{previous.text}</p>
				</section>
			)}
			{resultsFirst ? [resultList(), current()] : [current(), resultList()]}
		</section>
	);

	function current() {
		return (
			summary && (
				<section key="summary" className="okrCard">
					<div className="okrCardHeader">
						<div className="okrCardHeading">
							<h2 tabIndex={-1}>{summaryTitle}</h2>
							{resultsFirst ? <span className="okrTag">{tr("关键结果有更新")}</span> : counts}
						</div>
						<div className="okrCardMeta">{source(summary.turn, "summary", summaryTitle)}</div>
					</div>
					{showProgress && progressTarget && (
						<div id={anchorId(progressTarget)} className="okrLead" tabIndex={-1}>
							<p className={summary.progress ? "okrLeadText" : "okrLeadText muted"}>
								{summary.progress || "—"}
							</p>
							<div className="okrRowActions">
								{summary.progress
									? discuss(progressTarget)
									: goal.status !== "archived" && (
											<ClearedDraft id={anchorId(progressTarget)} comment={comment} />
										)}
							</div>
						</div>
					)}
					{(showNextFocus || showDecision) && (
						<div className="okrCardFooter">
							{showNextFocus && nextFocusTarget && (
								<div id={anchorId(nextFocusTarget)} className="okrFact okrNext" tabIndex={-1}>
									<span className="okrFactLabel">
										<Icon name="arrow-right" />
										{tr(conclusions.nextFocus)}
									</span>
									<span className={summary.nextFocus ? "okrFactValue" : "okrFactValue muted"}>
										{summary.nextFocus || "—"}
									</span>
									<div className="okrRowActions">
										{summary.nextFocus
											? discuss(nextFocusTarget)
											: goal.status !== "archived" && (
													<ClearedDraft id={anchorId(nextFocusTarget)} comment={comment} />
												)}
									</div>
								</div>
							)}
							{showDecision && decisionTarget && (
								<div id={anchorId(decisionTarget)} className="okrFact okrDecision" tabIndex={-1}>
									<span className="okrFactLabel">{tr(conclusions.decision)}</span>
									<span className={summary.decision ? "okrFactValue" : "okrFactValue muted"}>
										{summary.decision || "—"}
									</span>
									<div className="okrRowActions">
										{summary.decision
											? discuss(decisionTarget)
											: goal.status !== "archived" && (
													<ClearedDraft id={anchorId(decisionTarget)} comment={comment} />
												)}
									</div>
								</div>
							)}
						</div>
					)}
				</section>
			)
		);
	}
	function resultList() {
		return (
			!!results.length && (
				<section key="results" className="okrResults">
					<div className="okrSectionHeader">
						<h2 tabIndex={-1}>{tr("关键结果")}</h2>
						{resultsFirst && counts}
					</div>
					<div className="okrList">
						{results.map((r, index) => {
							const repeated = results.some(
								(other) =>
									other.turn === r.turn &&
									other.description === r.description &&
									other.key !== r.key,
							);
							const subject = repeated
								? tr("关键结果 %@，%@", index + 1, r.description)
								: r.description;
							const target = resultTarget(r);
							return (
								<div
									key={r.key}
									id={anchorId(target)}
									className="okrResult"
									data-result={r.status}
									tabIndex={-1}
								>
									<span className="okrTag okrStatus" data-result={r.status}>
										<i className="okrDot" aria-hidden="true" />
										{tr(statuses[r.status])}
									</span>
									<div className="okrResultBody">
										<p className="okrDescription">{r.description}</p>
										{(r.progress || r.target) && (
											<div className="okrMetrics">
												{r.target ? (
													<>
														{r.progress && (
															<span className="okrMetric">
																<span className="okrMetricLabel">{tr("当前")}</span>
																<span className="okrMetricValue">{r.progress}</span>
															</span>
														)}
														<span className="okrMetric">
															<span className="okrMetricLabel">{tr("目标值")}</span>
															<span className="okrMetricValue">{r.target}</span>
														</span>
													</>
												) : (
													<span className="okrMetricValue">{r.progress}</span>
												)}
											</div>
										)}
									</div>
									<div className="okrRowActions">
										{source(r.turn, "result-" + r.key, subject)}
										{discuss(target)}
									</div>
								</div>
							);
						})}
					</div>
				</section>
			)
		);
	}
}
