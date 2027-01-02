import { tr, useLanguage } from "../i18n";
import {
	useEffect,
	useLayoutEffect,
	useMemo,
	useState,
	useRef,
	type DragEvent,
	type RefObject,
} from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import {
	api,
	submitWithAttachments,
	type Entry,
	type Goal,
	type ExecutionTurn,
	type OkrTarget,
} from "../api";
import { turnLabel, turnStatus, revealComment, type CommentTarget } from "./Turn";
import { formatCallCount } from "./traceFormat";
import { okrLabel, anchorId, currentOkrTarget } from "./OkrBoard";
import { useCommentDrafts, type CommentDraft } from "./CommentDrafts";
import {
	AttachmentList,
	AttachmentPreview,
	DraftAttachmentList,
	isImageMime,
	maxAttachments,
	revokeDraftPreviews,
	validateAttachmentFile,
	type DraftAttachment,
} from "./attachments";
import { MentionInput, type MentionAttachment, type MentionInputHandle } from "./MentionInput";
import {
	Action,
	AgentMark,
	Button,
	Clamp,
	date,
	formatDuration,
	Icon,
	Loader,
	Problem,
	Sheet,
	Text,
	agentName,
} from "../ui";

type SubmitPayload = {
	okrTarget?: CommentTarget["okrTarget"];
	key: string;
	thread?: string;
	turnId?: string;
	quote?: string;
	quoteStart?: number;
	draft: CommentDraft;
};

function previousSummary(target: OkrTarget | undefined, board: Goal["okr"]) {
	return target?.kind === "summary" && board?.summaryNeedsReview;
}

// A saved quote can predate even the last summary. Only tag matching text.
function commentLabel(target: OkrTarget, board: Goal["okr"]) {
	const label = okrLabel(target, board);
	return previousSummary(target, board) && currentOkrTarget(board, target)?.text === target.text
		? tr("上次摘要") + " · " + label
		: label;
}

function CommentComposer({
	goal,
	entry,
	active,
	target,
	turnQuote,
	placeholder,
	open,
	editor,
	draftKey,
	draft,
	fileError,
	onBodyChange,
	onAttachFiles,
	onRemoveFile,
	onSubmitted,
	choose,
	clear,
}: {
	goal: Goal;
	entry?: ExecutionTurn;
	active?: Entry;
	target?: CommentTarget;
	turnQuote?: string;
	placeholder: string;
	open: boolean;
	editor: RefObject<MentionInputHandle | null>;
	draftKey: string;
	draft?: CommentDraft;
	fileError: unknown;
	onBodyChange: (key: string, next: string) => void;
	onAttachFiles: (key: string, list: Iterable<File>) => void;
	onRemoveFile: (key: string, id: string) => void;
	onSubmitted: (key: string, draft?: CommentDraft) => void;
	choose: (target: CommentTarget) => void;
	clear: () => void;
}) {
	const picker = useRef<HTMLInputElement>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const followSubmission = useRef<CommentDraft | undefined>(undefined);
	const [dragging, setDragging] = useState(false);
	const { body = "", files = [] } = draft ?? {};
	const quoted = target?.okrTarget && (draft ? draft.okrTarget : target.okrTarget);
	const quoteLabel = quoted ? commentLabel(quoted, goal.okr) : turnQuote;
	const current = quoted && currentOkrTarget(goal.okr, quoted);
	const available = draft?.detachedFrom && currentOkrTarget(goal.okr, draft.detachedFrom);
	const previous = previousSummary(current || available, goal.okr);
	const currentLabel = current && commentLabel(current, goal.okr);
	// A sibling summary field can change the shared version without changing the quote.
	const changed =
		quoted &&
		(quoted.text !== current?.text ||
			(quoted.kind === "keyResult" &&
				(current?.kind !== "keyResult" || quoted.status !== current.status)));

	const mentionAttachments = useMemo<MentionAttachment[]>(() => {
		const out: MentionAttachment[] = files.map((f) => ({
			id: f.id,
			name: f.name,
			isImage: f.isImage,
		}));
		for (const att of goal.attachments ?? []) {
			if (att.name) {
				out.push({
					id: "goal:" + att.id,
					name: att.name,
					isImage: isImageMime(att.mime),
				});
			}
		}
		return out;
	}, [files, goal.attachments]);

	function onDragOver(e: DragEvent<HTMLFormElement>) {
		if (!Array.from(e.dataTransfer.types).includes("Files")) return;
		e.preventDefault();
		setDragging(true);
	}
	function onDragLeave(e: DragEvent<HTMLFormElement>) {
		if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
		setDragging(false);
	}
	function onDrop(e: DragEvent<HTMLFormElement>) {
		setDragging(false);
		const dropped = Array.from(e.dataTransfer.files);
		if (!dropped.length) return;
		e.preventDefault();
		onAttachFiles(draftKey, dropped);
	}
	const mutationKey = ["submitComment", goal.id, draftKey];
	const save = useMutation({
		mutationKey,
		mutationFn: ({ key: _key, draft, ...comment }: SubmitPayload) =>
			submitWithAttachments(
				"/comments",
				{ id: goal.id, ...comment, body: draft.body.trim(), send: true },
				draft.files,
			),
		onSuccess: ({ id }, payload) => {
			onSubmitted(payload.key, payload.draft);
			if (followSubmission.current === payload.draft) {
				choose({ thread: payload.thread ?? id, turnId: payload.turnId ?? "" });
			}
		},
	});
	// Leaving the editor cancels navigation, even if the same KR is opened again.
	useLayoutEffect(
		() => () => {
			followSubmission.current = undefined;
		},
		[open, draftKey, draft],
	);
	// Returning to a quote restores the same immutable draft, but not the
	// editor's mutation observer. Keep its send state until the draft changes.
	const submission = useMutationState({
		filters: {
			mutationKey,
			predicate: ({ state }) => (state.variables as SubmitPayload | undefined)?.draft === draft,
		},
		select: ({ state }) => ({ pending: state.status === "pending", error: state.error }),
	}).at(-1);

	useEffect(() => {
		if (!open || !target || target.focus === false || (target.thread && !active)) return;
		function focusEditor() {
			const box = editor.current;
			box?.focus({ preventScroll: true });
			box?.scrollIntoView({ block: "nearest" });
		}
		let frame = requestAnimationFrame(() => {
			// WebKit can still report the drawer as hidden on the first frame of its transition.
			const form = formRef.current;
			if (form && getComputedStyle(form).visibility === "hidden") {
				frame = requestAnimationFrame(focusEditor);
			} else {
				focusEditor();
			}
		});
		return () => cancelAnimationFrame(frame);
	}, [open, target, active?.id, editor]);

	const agent = agentName(goal.agent);
	const disabled = submission?.pending || changed || (!body.trim() && !files.length);
	const label = goal.busy
		? tr("本轮结束后发给 %@", agent)
		: !goal.session
			? tr("发送并启动 %@", agent)
			: goal.status === "resting"
				? tr("发给 %@ 并恢复", agent)
				: tr("发给 %@", agent);

	return (
		<form
			ref={formRef}
			className="compose"
			data-dragging={dragging || undefined}
			onDragOver={onDragOver}
			onDragLeave={onDragLeave}
			onDrop={onDrop}
			onSubmit={(e) => {
				e.preventDefault();
				if (!disabled && draft) {
					followSubmission.current = draft;
					save.mutate({
						key: draftKey,
						thread: active?.id,
						turnId: entry?.id ?? target?.turnId,
						quote: target?.quote,
						quoteStart: target?.quoteStart,
						okrTarget: current,
						draft,
					});
				}
			}}
		>
			<div
				key={quoted && `${anchorId(quoted)}-${quoted.version}`}
				className={quoted || available ? "okrContext" : undefined}
			>
				{target && !active && !target.detachedDraft && (
					<div className="actions quoted">
						<span className={quoted ? undefined : "clip"} title={quoteLabel}>
							{quoteLabel}
						</span>
						<Action
							name="close"
							label={tr("取消引用")}
							disabled={save.isPending}
							run={() => {
								if (quoted && (body || files.length)) {
									choose({ turnId: "", detachedDraft: draftKey });
									return;
								}
								onSubmitted(draftKey);
								clear();
							}}
						/>
					</div>
				)}
				{available && (
					<div className="actions quoted updatedQuote">
						<span>{tr("未引用 · %@", commentLabel(available, goal.okr))}</span>
						<button
							type="button"
							disabled={save.isPending}
							onClick={() => choose({ turnId: "", okrTarget: available })}
						>
							{previous ? tr("引用上次摘要") : tr("引用当前值")}
						</button>
					</div>
				)}
				{changed && (
					<div className="actions quoted updatedQuote" role="status">
						{current && currentLabel ? (
							<>
								<span title={currentLabel}>
									{previous ? currentLabel : tr("现值 %@", currentLabel)}
								</span>
								<button
									type="button"
									disabled={save.isPending}
									onClick={() => {
										choose({ turnId: "", okrTarget: current });
									}}
								>
									{previous ? tr("引用上次摘要") : tr("引用新值")}
								</button>
							</>
						) : (
							tr("此项已清空，请取消引用")
						)}
					</div>
				)}
				<DraftAttachmentList
					drafts={files}
					disabled={save.isPending}
					onRemoveDraft={(id) => onRemoveFile(draftKey, id)}
				/>
			</div>
			<MentionInput
				ref={editor}
				draftKey={draftKey}
				value={body}
				onChange={(next) => onBodyChange(draftKey, next)}
				projectId={goal.project}
				cwd={goal.execution?.cwd}
				attachments={mentionAttachments}
				ariaLabel={tr("评论内容")}
				placeholder={quoted && previous && !changed ? tr("评论上次摘要…") : placeholder}
				disabled={save.isPending}
				submitOnEnter
				onSubmit={() => {
					if (!disabled) formRef.current?.requestSubmit();
				}}
				onPasteFiles={(list) => onAttachFiles(draftKey, list)}
			/>
			<input
				ref={picker}
				type="file"
				multiple
				hidden
				onChange={(e) => {
					if (e.target.files?.length) onAttachFiles(draftKey, e.target.files);
					e.target.value = "";
				}}
			/>
			<div className="line">
				<span className="actions recipient">
					<AgentMark name={goal.agent} />
					<span className="clip">{label}</span>
				</span>
				<div className="actions composeTools">
					<Action
						name="mention"
						label={tr("引用文件 (@)")}
						disabled={save.isPending}
						run={() => editor.current?.openMention()}
					/>
					<Action
						name="attach"
						label={tr("添加文件")}
						disabled={save.isPending || files.length >= maxAttachments}
						run={() => picker.current?.click()}
					/>
					<Button
						busy={submission?.pending}
						className="submitComment"
						aria-label={label}
						type="submit"
						tip={label + " (Enter)"}
						disabled={disabled}
					>
						<Icon name="send" />
					</Button>
				</div>
			</div>
			<Problem error={fileError || submission?.error} />
		</form>
	);
}

export function Comments({
	goal,
	entry,
	items,
	view,
	revealResolved,
	turns,
	target,
	choose,
	clear,
	open,
	close,
}: {
	goal: Goal;
	entry?: ExecutionTurn;
	items: Entry[];
	view: (id: string, tab?: "body" | "tools", fromDiscussion?: boolean) => void;
	revealResolved?: boolean;
	turns: ExecutionTurn[];
	target?: CommentTarget;
	choose: (target: CommentTarget) => void;
	clear: () => void;
	open: boolean;
	close: () => void;
}) {
	const lang = useLanguage();
	const editor = useRef<MentionInputHandle>(null);
	const [preview, setPreview] = useState<{ id: string; name: string }>();
	const [resolvedOpen, setResolvedOpen] = useState(false);
	useLayoutEffect(() => {
		if (revealResolved) setResolvedOpen(true);
	}, [revealResolved]);

	const [drafts, setDrafts] = useCommentDrafts();
	const draftsRef = useRef(drafts);
	draftsRef.current = drafts;
	const [fileError, setFileError] = useState<unknown>();

	useEffect(() => {
		return () => {
			for (const draft of Object.values(draftsRef.current)) {
				revokeDraftPreviews(draft.files);
			}
		};
	}, []);

	const active = items.find((c) => c.id === target?.thread && !c.resolved);
	const stale = !!target?.thread && !active;

	useEffect(() => {
		if (stale) clear();
	}, [stale, clear]);

	const draftKey =
		active?.id ??
		target?.detachedDraft ??
		(target?.okrTarget
			? anchorId(target.okrTarget)
			: JSON.stringify([
					entry?.id ?? "",
					target?.turnId ?? "",
					target?.quoteStart ?? null,
					target?.quote ?? "",
				]));

	useEffect(() => {
		setFileError(undefined);
	}, [draftKey]);

	// Returning to the same row restores the measurement the draft was written against.
	function updateDraft(key: string, change: (draft: CommentDraft) => Partial<CommentDraft>) {
		setDrafts((prev) => {
			// Only a new draft inherits the row's quote. Editing a detached draft must not reattach it.
			const previous = prev[key] ?? { body: "", files: [], okrTarget: target?.okrTarget };
			const next = { ...previous, ...change(previous) };
			if (next.body || next.files.length) return { ...prev, [key]: next };
			const { [key]: _, ...rest } = prev;
			return rest;
		});
	}

	function attachFiles(key: string, list: Iterable<File>) {
		setFileError(undefined);
		const incoming = Array.from(list);
		if (!incoming.length) return;
		const existing = draftsRef.current[key]?.files ?? [];
		if (existing.length + incoming.length > maxAttachments) {
			setFileError(Error(tr("最多上传 6 个附件")));
			return;
		}
		const added: DraftAttachment[] = [];
		try {
			for (const file of incoming) added.push(validateAttachmentFile(file));
		} catch (e) {
			revokeDraftPreviews(added);
			setFileError(e);
			return;
		}
		updateDraft(key, ({ files }) => ({ files: [...files, ...added] }));
	}

	function removeFile(key: string, id: string) {
		setFileError(undefined);
		const current = draftsRef.current[key]?.files ?? [];
		const removed = current.find((item) => item.id === id);
		if (removed) revokeDraftPreviews([removed]);
		updateDraft(key, ({ files }) => ({ files: files.filter((item) => item.id !== id) }));
	}

	function clearSubmittedDraft(key: string, submitted?: CommentDraft) {
		// Each edit, attachment or quote change creates a new draft at the same key.
		if (submitted && draftsRef.current[key] !== submitted) return;
		setFileError(undefined);
		revokeDraftPreviews(draftsRef.current[key]?.files ?? []);
		updateDraft(key, () => ({ body: "", files: [] }));
	}

	const { roots, resolved, threads, sources, turnsByComment } = useMemo(() => {
		const threadMap = new Map<string, Entry[]>();
		const latestActivity = new Map<string, { created: number; index: number }>();
		items.forEach((item, index) => {
			const rootId = item.thread || item.id;
			const prev = latestActivity.get(rootId);
			if (
				!prev ||
				item.created > prev.created ||
				(item.created === prev.created && index > prev.index)
			) {
				latestActivity.set(rootId, { created: item.created, index });
			}
			if (item.thread) {
				const responses = threadMap.get(item.thread) ?? [];
				responses.push(item);
				threadMap.set(item.thread, responses);
			}
		});
		const rootList = items
			.filter((c) => !c.thread)
			.sort((a, b) => {
				const la = latestActivity.get(a.id) ?? { created: a.created, index: 0 };
				const lb = latestActivity.get(b.id) ?? { created: b.created, index: 0 };
				return lb.created - la.created || lb.index - la.index;
			});
		const resolvedList = rootList.filter((c) => c.resolved);
		const sourceMap = new Map(turns.map((p) => [p.id, turnLabel(p)]));
		// Retrying reuses the comment but gives each attempt a new turn.
		const byComment = new Map<string, ExecutionTurn[]>();
		for (const t of turns) {
			if (!t.commentId) continue;
			const runs = byComment.get(t.commentId);
			if (runs) runs.push(t);
			else byComment.set(t.commentId, [t]);
		}
		return {
			roots: rootList,
			resolved: resolvedList,
			threads: threadMap,
			sources: sourceMap,
			turnsByComment: byComment,
		};
	}, [items, turns, lang]);

	useEffect(() => {
		if (!resolved.length && resolvedOpen) setResolvedOpen(false);
	}, [resolved.length, resolvedOpen]);

	const replyHint = (root: Entry) =>
		(threads.get(root.id)?.at(-1) ?? root).author === "我" ? tr("补充评论…") : tr("回复…");
	const change = useMutation({
		mutationFn: ({ action, id }: { action: string; id: string }) =>
			api("/comments/" + action, { id: goal.id, comment: id }),
	});
	const resetChange = change.reset;
	useLayoutEffect(() => resetChange, [draftKey, open, resetChange]);
	const archived = goal.status === "archived";
	const agent = agentName(goal.agent);
	const composer = (
		<CommentComposer
			goal={goal}
			entry={entry}
			active={active}
			target={target}
			turnQuote={target ? (target.quote ?? sources.get(target.turnId)) : undefined}
			placeholder={
				active
					? replyHint(active)
					: target?.okrTarget
						? tr("评论现状…")
						: entry || (target && !target.detachedDraft)
							? tr("评论本轮…")
							: tr("添加评论…")
			}
			open={open}
			editor={editor}
			draftKey={draftKey}
			draft={drafts[draftKey]}
			fileError={fileError}
			onBodyChange={(key, body) => updateDraft(key, () => ({ body }))}
			onAttachFiles={attachFiles}
			onRemoveFile={removeFile}
			onSubmitted={clearSubmittedDraft}
			choose={(next) => {
				if (next.okrTarget || next.detachedDraft) {
					updateDraft(draftKey, (draft) => ({
						okrTarget: next.okrTarget,
						detachedFrom: next.detachedDraft ? draft.okrTarget : undefined,
					}));
				}
				choose(next);
			}}
			clear={clear}
		/>
	);
	function card(root: Entry) {
		const selected = active?.id === root.id;
		const replies = threads.get(root.id) ?? [];
		const messages = [root, ...replies];
		const attachedRuns = new Map<string, ExecutionTurn[]>();
		for (const [i, msg] of messages.entries()) {
			const runs = turnsByComment.get(msg.id);
			if (!runs) continue;
			const next = messages[i + 1];
			for (const run of runs) {
				const host =
					next &&
					next.author !== "我" &&
					!attachedRuns.has(next.id) &&
					next.created >= run.started / 1000 - 2 &&
					(run.ended == null || next.created <= run.ended / 1000 + 5)
						? next
						: msg;
				const existing = attachedRuns.get(host.id);
				if (existing) existing.push(run);
				else attachedRuns.set(host.id, [run]);
			}
		}
		function runButton(run: ExecutionTurn) {
			const repeated = run.commentId && (turnsByComment.get(run.commentId)?.length ?? 0) > 1;
			const metrics: string[] = [];
			if (run.callCount > 0) metrics.push(formatCallCount(run.callCount));
			if (run.ended != null && run.ended > run.started) {
				metrics.push(formatDuration(run.ended - run.started));
			}
			const title = tr("查看执行");
			const runParts = repeated ? [turnLabel(run), turnStatus(run), title] : [...metrics, title];
			return (
				<button
					key={run.id}
					type="button"
					className="commentRun"
					id={"comment-run-" + run.id}
					aria-label={[turnLabel(run), turnStatus(run), ...metrics, title].join(" ")}
					onClick={() =>
						view(run.id, run.callCount > 0 ? "tools" : "body", !entry && !!root.okrTarget)
					}
				>
					<Icon name="tool" />
					<span className="commentRunMeta">
						{runParts.map((part, idx) => (
							<span key={idx}>{part}</span>
						))}
					</span>
				</button>
			);
		}
		const closed = !!root.resolved;
		const openReply = (focus = true) =>
			choose({ turnId: root.turnId ?? "", thread: root.id, focus });
		function toggleThread() {
			const action = closed ? "reopen" : "resolve";
			change.mutate(
				{ action, id: root.id },
				{
					onSuccess: () => {
						if (closed) openReply();
						else if (selected) clear();
					},
				},
			);
		}
		return (
			<section className="threadCard" key={root.id} data-selected={selected}>
				{root.okrTarget && (
					<button
						className="citation"
						title={
							previousSummary(root.okrTarget, goal.okr) ? tr("查看上次摘要") : tr("查看当前值")
						}
						onClick={() => {
							const id = anchorId(root.okrTarget!);
							if (window.matchMedia("(max-width: 1199px)").matches) close();
							requestAnimationFrame(() => {
								const row = document.getElementById(id);
								row?.scrollIntoView({ block: "center" });
								row?.focus({ preventScroll: true });
							});
						}}
					>
						{commentLabel(root.okrTarget, goal.okr)}
					</button>
				)}
				{root.turnId && (
					<button
						className="citation"
						title={tr("查看原文")}
						onClick={() => {
							if (root.turnId) view(root.turnId, "body");
							if (!closed) openReply(false);
							if (window.matchMedia("(max-width: 1199px)").matches) close();
							requestAnimationFrame(() => revealComment(root));
						}}
					>
						{root.quote || sources.get(root.turnId) || tr("轮次")}
					</button>
				)}
				<div className="threadMessages">
					{messages.map((c, index) => {
						const hasNext = index < messages.length - 1;
						return (
							<div key={c.id} className="commentRow" data-connected={hasNext || undefined}>
								<div className="commentRail">
									<span className="avatar" data-kind={c.author === "我" ? "person" : "agent"}>
										<AgentMark name={c.author} />
									</span>
									{hasNext && <span className="threadLine" aria-hidden="true" />}
								</div>
								<div className="commentMain">
									<div className="author">
										<span className="authorName">{agentName(c.author)}</span>
										<time>{date(c.created)}</time>
										{c === root && !archived && (
											<span className="push">
												<Action
													name={closed ? "undo" : "check"}
													label={closed ? tr("重新打开讨论") : tr("解决讨论")}
													disabled={change.isPending}
													run={toggleThread}
												/>
											</span>
										)}
									</div>
									{c.body && (
										<Clamp
											watch={c.body}
											wrapperClassName="commentBody"
											contentClassName="commentCopy"
											scrollBackOnCollapse
										>
											<Text body={c.body} />
										</Clamp>
									)}
									{!!c.attachments?.length && (
										<AttachmentList
											items={c.attachments}
											onOpenImage={(id, name) => setPreview({ id, name })}
										/>
									)}
									{attachedRuns.get(c.id)?.map(runButton)}
									{c.delivery === "failed" && (
										<span className="actions delivery failed" role="alert">
											{tr("执行中断")}
											{!archived && !closed && (
												<button
													disabled={change.isPending}
													onClick={() => change.mutate({ action: "retry", id: c.id })}
												>
													{tr("重新发送")}
												</button>
											)}
										</span>
									)}
									{(c.delivery === "running" || c.delivery === "queued") && (
										<span className="actions delivery" role="status">
											{c.delivery === "running" ? (
												<>
													<Loader />
													{tr("%@ 正在处理", agent)}
												</>
											) : (
												tr("等待 %@ 空闲", agent)
											)}
										</span>
									)}
								</div>
							</div>
						);
					})}
				</div>
				{!archived &&
					!closed &&
					(selected ? (
						composer
					) : (
						<button className="replyHere" onClick={() => openReply()}>
							{replyHint(root)}
						</button>
					))}
			</section>
		);
	}
	return (
		<aside className="rightPane comments" data-open={open} inert={!open}>
			<header data-tauri-drag-region="deep">
				{entry ? tr("轮次评论") : tr("评论")}
				{roots.length - resolved.length > 0 && (
					<span className="muted">{roots.length - resolved.length}</span>
				)}
				<div className="push actions">
					{target?.thread && (
						<Action
							name="plus"
							label={tr("新评论")}
							run={() => {
								clear();
								requestAnimationFrame(() => editor.current?.focus());
							}}
						/>
					)}
					<Action name="close" className="rightPaneClose" label={tr("关闭评论")} run={close} />
				</div>
			</header>
			<div
				className="scroll discussion"
				tabIndex={items.length ? 0 : undefined}
				role="region"
				aria-label={tr("评论列表")}
			>
				{resolved.length > 0 && (
					<details
						className="resolvedThreads"
						open={resolvedOpen}
						onToggle={(e) => setResolvedOpen(e.currentTarget.open)}
					>
						<summary>{tr("已解决 %@", resolved.length)}</summary>
						{resolvedOpen && resolved.map(card)}
					</details>
				)}
				{roots.length ? (
					roots.filter((c) => !c.resolved).map(card)
				) : (
					<div className="empty muted">
						<Icon name="comment" />
						{entry ? tr("本轮还没有评论") : tr("这个目标还没有评论")}
					</div>
				)}
			</div>
			<Problem error={change.error} />
			{archived ? (
				<p className="archivedNotice">{tr("已归档目标为只读，取消归档后可继续讨论")}</p>
			) : (
				!active && composer
			)}
			{preview && (
				<Sheet title={preview.name} size="lg" close={() => setPreview(undefined)}>
					<AttachmentPreview id={preview.id} name={preview.name} />
				</Sheet>
			)}
		</aside>
	);
}
