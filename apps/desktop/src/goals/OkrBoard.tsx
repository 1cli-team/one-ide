import { useState } from "react";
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
function openThreadCount(count: number) {
	return count === 1 ? tr("1 条未解决讨论") : tr("%@ 条未解决讨论", count);
}
function hasAmbiguousName(results: KeyResult[], row: KeyResult) {
	// A name can contain the quote separator, so "A" and "A — B" can match the same quote.
	const prefix = row.description + " — ";
	return results.some((r) => {
		if (r.key === row.key) return false;
		const other = r.description + " — ";
		return prefix.startsWith(other) || other.startsWith(prefix);
	});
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
// Row numbers change when risk changes. Keep the key in the presentation only.
function needsResultKey(board: Goal["okr"], target: OkrTarget) {
	if (target.kind !== "keyResult" || !board) return false;
	const row = board.keyResults.find((r) => r.key === target.key);
	return (
		!row ||
		!target.text.startsWith(row.description + " — ") ||
		hasAmbiguousName(board.keyResults, row)
	);
}

export function okrLabel(target: OkrTarget, board: Goal["okr"]) {
	const label =
		target.kind === "summary" ? tr(conclusions[target.key]) : tr(statuses[target.status]);
	const prefix = needsResultKey(board, target) ? target.key + " · " : "";
	return prefix + label + (language === "en" ? " · " : "　") + target.text;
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

function ResultGlyph({ status }: { status: KeyResult["status"] }) {
	if (status === "achieved") {
		return (
			<span className="okrGlyph" data-result="achieved" aria-hidden="true">
				<Icon name="success" />
			</span>
		);
	}
	if (status === "at_risk") {
		return (
			<span className="okrGlyph" data-result="at_risk" aria-hidden="true">
				<Icon name="warning" />
			</span>
		);
	}
	return <span className="okrGlyph okrRing" data-result="in_progress" aria-hidden="true" />;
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
	const [decisionOpen, setDecisionOpen] = useState<boolean>();
	const board = goal.okr;
	const summary = board?.summary;
	const failures = board?.recentFailures;
	const results = board?.keyResults ?? [];
	const resultsFirst = !summary || board?.summaryNeedsReview;
	const risk = results.filter((r) => r.status === "at_risk").length;
	const met = results.filter((r) => r.status === "achieved").length;
	const counts = results.length > 0 && (
		<div className="okrProgressGroup">
			{risk > 0 && (
				<span className="okrRiskCount">
					<Icon name="warning" />
					{tr("%@ 项有风险", risk)}
				</span>
			)}
			<span className={met === results.length ? "okrRatio done" : "okrRatio"}>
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
	const discuss = (target: OkrTarget, showCount = true) => {
		if (goal.status === "archived") return null;
		const id = anchorId(target);
		const count = showCount ? (commentCounts.get(id) ?? 0) : 0;
		const draft = hasDraft(id);
		const open = () =>
			comment(
				drafts[id]?.detachedFrom
					? { turnId: "", detachedDraft: id }
					: { turnId: "", okrTarget: target },
			);
		const subject = needsResultKey(board, target) ? target.key + " · " + target.text : target.text;
		const label = draft
			? tr("继续草稿") + " · " + (target.kind === "summary" ? tr(conclusions[target.key]) : subject)
			: tr("评论 %@", subject);
		if (draft || count > 0) {
			return (
				<Button
					type="button"
					className="okrDiscuss linked"
					tip={label}
					aria-label={count ? label + " · " + openThreadCount(count) : label}
					onClick={open}
				>
					{draft && <span>{tr("草稿")}</span>}
					{count > 0 && (
						<>
							<Icon name="comment" />
							<span>{count}</span>
						</>
					)}
				</Button>
			);
		}
		return <Action name="comment" className="okrDiscuss" label={label} run={open} />;
	};
	const previous = !summary && !results.length ? latestSummary(turns) : undefined;
	if (!summary && !results.length && !previous && !failures) return null;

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
	const decisionId = decisionTarget ? anchorId(decisionTarget) : "";
	const decisionCount = commentCounts.get(decisionId) ?? 0;
	const isDecisionExpanded =
		decisionOpen ?? (decisionCount > 0 || (goal.status !== "archived" && hasDraft(decisionId)));
	// Capture the default on the first nonempty decision, including on legacy goals.
	// Live discussion updates must not shift the results under the reader.
	if (decisionOpen === undefined && summary?.decision) setDecisionOpen(isDecisionExpanded);

	return (
		<section className="okrBoard" aria-label={tr("当前现状")}>
			{failures && (
				<div className="okrAlert" role="status">
					<Icon name="error" />
					<span className="okrAlertText">
						{failures.count === 1
							? tr("最近一次推进失败")
							: tr("连续 %@ 轮推进失败", failures.count)}
					</span>
					{source(failures.turn, "failure")}
				</div>
			)}
			{previous && (
				<section className="okrBrief">
					<div className="okrBriefHead">
						<h2 tabIndex={-1}>{tr("最近一次总结")}</h2>
						<div className="okrBriefMeta">
							{source(previous.turn, "legacy", tr("最近一次总结"))}
						</div>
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
				<section key="summary" className="okrBrief">
					<div className="okrBriefHead">
						<div className="okrBriefHeading">
							<h2 tabIndex={-1}>{summaryTitle}</h2>
							{resultsFirst ? <span className="okrNote">{tr("关键结果有更新")}</span> : counts}
						</div>
						<div className="okrBriefMeta">{source(summary.turn, "summary", summaryTitle)}</div>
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
						<div className="okrBriefFooter">
							{showNextFocus && nextFocusTarget && (
								<div id={anchorId(nextFocusTarget)} className="okrNext" tabIndex={-1}>
									<span className="okrNextIcon" aria-hidden="true">
										<Icon name="arrow-right" />
									</span>
									<div className="okrNextBody">
										<span className="okrInlineLabel">{tr(conclusions.nextFocus)}</span>
										<span className={summary.nextFocus ? "okrNextText" : "okrNextText muted"}>
											{summary.nextFocus || "—"}
										</span>
									</div>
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
								<div
									id={decisionId}
									className="okrDecision"
									data-open={!!summary.decision && isDecisionExpanded}
									tabIndex={-1}
									onFocus={(event) => {
										if (event.target === event.currentTarget) setDecisionOpen(true);
									}}
								>
									{summary.decision ? (
										<button
											type="button"
											className="okrDecisionToggle"
											aria-expanded={isDecisionExpanded}
											onClick={() => setDecisionOpen(!isDecisionExpanded)}
										>
											<Icon name="chevron-right" />
											<span className="okrInlineLabel">{tr(conclusions.decision)}</span>
											{!isDecisionExpanded && (
												<span className="okrDecisionPreview">{summary.decision}</span>
											)}
											{!isDecisionExpanded && decisionCount > 0 && goal.status !== "archived" && (
												<span
													className="okrDecisionCount"
													role="img"
													aria-label={openThreadCount(decisionCount)}
												>
													<Icon name="comment" />
													{decisionCount}
												</span>
											)}
										</button>
									) : (
										<div className="line okrDecisionEmpty">
											<span className="okrInlineLabel">{tr(conclusions.decision)} —</span>
											{goal.status !== "archived" && (
												<ClearedDraft id={decisionId} comment={comment} />
											)}
										</div>
									)}
									{summary.decision && isDecisionExpanded && (
										<div className="okrDecisionBody">
											<p className="okrDecisionText">{summary.decision}</p>
											<div className="okrRowActions">{discuss(decisionTarget)}</div>
										</div>
									)}
								</div>
							)}
							{decisionTarget?.text &&
								!isDecisionExpanded &&
								hasDraft(decisionId) &&
								discuss(decisionTarget, false)}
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
					<div className="okrList" role="list">
						{results.map((r) => {
							const target = resultTarget(r);
							const repeated = hasAmbiguousName(results, r);
							const subject = repeated
								? tr("关键结果 %@，%@", r.key, r.description)
								: r.description;
							return (
								<div
									key={r.key}
									role="listitem"
									id={anchorId(target)}
									className="okrResult"
									data-result={r.status}
									tabIndex={-1}
								>
									<ResultGlyph status={r.status} />
									<div className="okrResultBody">
										<p className="okrDescription">
											<span>{r.description}</span>
											<span className="okrStatus">{tr(statuses[r.status])}</span>
											{repeated && <span className="okrResultKey">{r.key}</span>}
										</p>
										{r.progress && <p className="okrProgress">{r.progress}</p>}
										{r.target && (
											<p className="okrTarget">
												<span className="okrTargetLabel">{tr("目标值")}</span>
												<span>{r.target}</span>
											</p>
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
