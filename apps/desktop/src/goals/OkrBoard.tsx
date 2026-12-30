import { Fragment } from "react";
import type { Entry, ExecutionTurn, Goal, KeyResult, OkrTarget } from "../api";
import { language, tr } from "../i18n";
import { Action } from "../ui";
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
	const board = goal.okr;
	const summary = board?.summary;
	const failures = board?.recentFailures;
	const results = board?.keyResults ?? [];
	const risk = results.filter((r) => r.status === "at_risk").length;
	const met = results.filter((r) => r.status === "achieved").length;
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
		const match = comments.find((c) => c.okrTarget && anchorId(c.okrTarget) === anchorId(target));
		if (goal.status === "archived") return null;
		return (
			<Action
				name="comment"
				className={match ? "okrDiscuss linked" : "okrDiscuss"}
				label={tr("评论 %@", target.text)}
				run={() => comment({ turnId: "", okrTarget: target })}
			/>
		);
	};
	const resultList = results.length > 0 && (
		<Fragment key="results">
			<div className="okrHeading">
				<h2 tabIndex={-1}>{tr("关键结果")}</h2>
				<span>{tr("%@ 项有风险", risk)}</span>
				<span>{tr("%@ 项已达标", met)}</span>
			</div>
			{results.map((r, index) => {
				const repeated = results.some(
					(other) =>
						other.turn === r.turn && other.description === r.description && other.key !== r.key,
				);
				const subject = repeated ? tr("关键结果 %@，%@", index + 1, r.description) : r.description;
				const target = resultTarget(r);
				return (
					<div key={r.key} id={anchorId(target)} className="okrResult" tabIndex={-1}>
						<span className="okrStatus" data-result={r.status}>
							{tr(statuses[r.status])}
						</span>
						<span className="okrDescription">{r.description}</span>
						<span className="okrMeasure">{measurement(r)}</span>
						{source(r.turn, "result-" + r.key, subject)}
						{discuss(target)}
					</div>
				);
			})}
		</Fragment>
	);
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
			<div key={key} className="okrHeading">
				<span className={turn === failures?.turn ? "okrFailure" : undefined} aria-hidden={!!link}>
					{title}
				</span>
				{link}
				{preview && <span className="clip">{preview}</span>}
			</div>
		);
	};
	return (
		<section className="okrBoard">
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
				<>
					<div className="okrHeading">
						<h2 tabIndex={-1}>{tr("最近一次总结")}</h2>
						{source(previous.turn, "legacy", tr("最近一次总结"))}
					</div>
					<p>{previous.text}</p>
				</>
			)}
			{board?.summaryNeedsReview && resultList}
			{summary && (
				<>
					<div className="okrHeading">
						<h2 tabIndex={-1}>{summaryTitle}</h2>
						{board.summaryNeedsReview && <span>{tr("关键结果有更新")}</span>}
						{source(summary.turn, "summary", summaryTitle)}
					</div>
					{(["progress", "decision", "nextFocus"] as const).map((key) => {
						const text = summary[key];
						const target: OkrTarget = { kind: "summary", key, version: summary.version, text };
						return (
							<div key={key} id={anchorId(target)} className="okrFact" tabIndex={-1}>
								<span className="okrLabel">{tr(conclusions[key])}</span>
								<span>{text || "—"}</span>
								{text
									? discuss(target)
									: goal.status !== "archived" && (
											<ClearedDraft id={anchorId(target)} comment={comment} />
										)}
							</div>
						);
					})}
				</>
			)}
			{!board?.summaryNeedsReview && resultList}
		</section>
	);
}
