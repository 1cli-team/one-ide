import {
	useEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Tabs } from "@base-ui/react/tabs";
import { ToolTimeline, turnSources } from "./ToolTimeline";
import type { Entry, ExecutionTurn, Goal, TurnEventKind, OkrTarget } from "../api";
import { currentOkrTarget, okrLabel } from "./OkrBoard";
import { tr } from "../i18n";
import {
	AgentMark,
	agentName,
	Button,
	Clamp,
	date,
	formatDuration,
	Icon,
	isIMEEvent,
	Loader,
	Problem,
	Sheet,
	Text,
} from "../ui";

const eventKinds: Record<TurnEventKind, Parameters<typeof tr>[0]> = {
	judgment: "判断",
	decision: "选择",
	action: "行为",
	summary: "总结",
};

const outcomes = {
	in_progress: "运行中",
	completed: "已结束",
	failed: "失败",
	interrupted: "已中断",
} as const;

export function turnLabel(t: ExecutionTurn) {
	return tr("第 %@ 轮", t.turn);
}
export function turnStatus(t: ExecutionTurn) {
	return tr(outcomes[t.status]);
}

function summary(text: string) {
	if (!text) return undefined;
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const raw = nl < 0 ? text.slice(pos) : text.slice(pos, nl);
		pos = nl < 0 ? text.length : nl + 1;
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (!line.trim()) continue;
		const cleaned = line
			.replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+)?/, "")
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/\*\*|`/g, "")
			.trim();
		if (cleaned) return cleaned;
	}
	return undefined;
}

export function turnPreview(t: ExecutionTurn) {
	const events = t.events ?? [];
	const lastSummary = [...events].reverse().find((e) => e.kind === "summary" && e.text.trim());
	if (lastSummary) return lastSummary.text.trim();
	const lastEvent = [...events].reverse().find((e) => e.text.trim());
	if (lastEvent) return lastEvent.text.trim();
	if (t.source === "comment") {
		return summary(t.prompt) || tr(turnSources[t.source]);
	}
	return tr(turnSources[t.source]);
}

export type CommentTarget = {
	okrTarget?: OkrTarget;
	detachedDraft?: string;
	turnId: string;
	thread?: string;
	quote?: string;
	quoteStart?: number;
	focus?: boolean;
};

type TurnProps = {
	entry: ExecutionTurn;
	quoted?: OkrTarget;
	board: Goal["okr"];
	agent: string;
	comments: (Entry & { active?: boolean })[];
	comment: (target: CommentTarget) => void;
	onOpenTools?: () => void;
	onRetry?: () => void;
	retrying?: boolean;
	retryError?: unknown;
};

function isIgnoredQuoteNode(node: Node, root: HTMLElement) {
	const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
	if (!el || !root.contains(el)) return false;
	const ignored = el.closest("[data-quote-ignore]");
	return !!ignored && root.contains(ignored);
}

function quotableTextNodes(root: HTMLElement): Text[] {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const out: Text[] = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!isIgnoredQuoteNode(node, root)) out.push(node as Text);
	}
	return out;
}

// Measure offsets across non-ignored text nodes so localized labels (e.g. 判断 vs Judgment)
// never shift saved quoteStart coordinates across language switches.
function locate(root: HTMLElement, text: string, start: number) {
	const nodes = quotableTextNodes(root);
	const full = nodes.map((n) => n.data).join("");
	if (full.slice(start, start + text.length) !== text) return;
	const range = document.createRange();
	let pos = 0;
	for (const node of nodes) {
		const next = pos + node.data.length;
		if (pos <= start && start < next) range.setStart(node, start - pos);
		if (start + text.length <= next) {
			range.setEnd(node, start + text.length - pos);
			return range;
		}
		pos = next;
	}
}

function measureQuoteOffset(
	root: HTMLElement,
	range: Range,
): { quote: string; start: number } | null {
	const nodes = quotableTextNodes(root);
	let offset = 0;
	let start = -1;
	let quote = "";
	for (const node of nodes) {
		const len = node.data.length;
		if (!range.intersectsNode(node)) {
			if (range.comparePoint(node, 0) < 0) offset += len;
			continue;
		}
		const s = range.startContainer === node ? range.startOffset : 0;
		const e = range.endContainer === node ? range.endOffset : len;
		if (e <= s) {
			offset += len;
			continue;
		}
		if (start < 0) start = offset + s;
		quote += node.data.slice(s, e);
		offset += len;
	}
	if (start < 0 || !quote.trim()) return null;
	return { quote, start };
}

let revealToken = 0;
let revealFrame = 0;

export function revealComment(item: Entry, attempts = 15) {
	const token = ++revealToken;
	cancelAnimationFrame(revealFrame);
	function run(left: number) {
		if (token !== revealToken) return;
		const root = document.getElementById("turn-" + item.turnId);
		if (!root) {
			if (left > 0) revealFrame = requestAnimationFrame(() => run(left - 1));
			return;
		}
		const range =
			item.quote && item.quoteStart != null ? locate(root, item.quote, item.quoteStart) : undefined;
		if (item.quote && item.quoteStart != null && !range && left > 0) {
			// Wait briefly for lazy react-markdown to finish hydrating the turn body.
			revealFrame = requestAnimationFrame(() => run(left - 1));
			return;
		}
		const node = range?.startContainer.parentElement ?? root;
		node.scrollIntoView({ block: "center" });
		if (range) {
			const selection = window.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
		}
	}
	run(attempts);
}

function TurnCitation({ quoted, board }: { quoted: OkrTarget; board: Goal["okr"] }) {
	const [reading, setReading] = useState(false);
	const current = currentOkrTarget(board, quoted);
	const previous = quoted.kind === "summary" && board?.summaryNeedsReview;
	const turn =
		quoted.kind === "summary"
			? board?.summary?.turn
			: board?.keyResults.find((result) => result.key === quoted.key)?.turn;
	return (
		<>
			<button
				type="button"
				className="inlineLink"
				aria-haspopup="dialog"
				onClick={(event) => {
					// WebKit doesn't focus buttons on click. Give the dialog a return target.
					event.currentTarget.focus({ preventScroll: true });
					setReading(true);
				}}
			>
				{tr("核对评论引用")}
				<Icon name="chevron-right" />
			</button>
			{reading && (
				<Sheet title={tr("核对评论引用")} focusTitle close={() => setReading(false)}>
					<dl className="turnCitation">
						<dt>
							{previous ? tr("上次摘要") : tr("当前值")}
							{turn ? " · " + tr("第 %@ 轮", turn) : null}
						</dt>
						<dd>{current ? okrLabel(current, board) : turn ? tr("此项已清空") : "—"}</dd>
						<dt>{tr("评论引用")}</dt>
						<dd>{okrLabel(quoted, board)}</dd>
					</dl>
				</Sheet>
			)}
		</>
	);
}

function TurnBody({
	entry,
	quoted,
	board,
	agent,
	comments,
	comment,
	onOpenTools,
	onRetry,
	retrying,
	retryError,
}: TurnProps) {
	const ref = useRef<HTMLElement>(null);
	const setRoot = (node: HTMLElement | null) => {
		ref.current = node;
	};
	const [popup, setPopup] = useState<{ left: number; top: number; target: CommentTarget }>();
	useEffect(() => {
		const root = ref.current;
		if (!root || !comments.length || !CSS.highlights || typeof Highlight === "undefined") return;
		const container = root;
		const marks = CSS.highlights.get("quotes") ?? new Highlight();
		CSS.highlights.set("quotes", marks);
		const active = CSS.highlights.get("open-quote") ?? new Highlight();
		CSS.highlights.set("open-quote", active);
		let ranges: Range[] = [];
		function update() {
			for (const old of ranges) {
				marks.delete(old);
				active.delete(old);
			}
			ranges = [];
			for (const item of comments) {
				if (!item.quote || item.quoteStart == null) continue;
				const range = locate(container, item.quote, item.quoteStart);
				if (range) {
					marks.add(range);
					if (item.active) active.add(range);
					ranges.push(range);
				}
			}
		}
		update();
		const observer = new MutationObserver(update);
		observer.observe(root, { childList: true, subtree: true, characterData: true });
		return () => {
			observer.disconnect();
			for (const range of ranges) {
				marks.delete(range);
				active.delete(range);
			}
		};
	}, [comments, entry.events, entry.body]);

	useEffect(() => {
		if (!popup) return;
		const clear = () => setPopup(undefined);
		const changed = () => {
			const selection = window.getSelection();
			if (!selection?.rangeCount || selection.isCollapsed) return clear();
			const range = selection.getRangeAt(0);
			if (!ref.current?.contains(range.commonAncestorContainer)) return clear();
			const measured = measureQuoteOffset(ref.current, range);
			if (!measured || measured.quote !== popup.target.quote) clear();
		};
		const escape = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || isIMEEvent(e)) return;
			e.preventDefault();
			clear();
		};
		document.addEventListener("selectionchange", changed);
		document.addEventListener("scroll", clear, true);
		window.addEventListener("resize", clear);
		document.addEventListener("keydown", escape);
		return () => {
			document.removeEventListener("selectionchange", changed);
			document.removeEventListener("scroll", clear, true);
			window.removeEventListener("resize", clear);
			document.removeEventListener("keydown", escape);
		};
	}, [popup]);

	function capture() {
		const selection = window.getSelection();
		const root = ref.current;
		if (!root || !selection || selection.isCollapsed || !selection.rangeCount) return;
		const range = selection.getRangeAt(0);
		if (!root.contains(range.commonAncestorContainer)) return;
		const measured = measureQuoteOffset(root, range);
		if (!measured) return;
		const rect = range.getBoundingClientRect();
		const left = Math.max(84, Math.min(window.innerWidth - 84, rect.left + rect.width / 2));
		const top = Math.max(48, Math.min(window.innerHeight - 48, rect.top - 42));
		setPopup({
			left,
			top,
			target: { turnId: entry.id, quote: measured.quote, quoteStart: measured.start },
		});
	}

	const isCommentTurn = entry.source === "comment";
	const hasBody = !!entry.body.trim();
	const events = entry.events ?? [];
	const hasEvents = events.length > 0;
	const sectionTitle = hasEvents || !isCommentTurn ? tr("关键记录") : tr("回复");

	const handleMouseUp = (event: ReactMouseEvent<HTMLElement>) => {
		if (!window.getSelection()?.isCollapsed) return capture();
		for (const c of comments) {
			if (!c.quote || c.quoteStart == null) continue;
			const range = locate(event.currentTarget, c.quote, c.quoteStart);
			if (
				range &&
				Array.from(range.getClientRects()).some(
					(r) =>
						r.left <= event.clientX &&
						r.right >= event.clientX &&
						r.top <= event.clientY &&
						r.bottom >= event.clientY,
				)
			) {
				comment({ turnId: entry.id, thread: c.id });
				return;
			}
		}
	};
	const handleKeyUp = (e: ReactKeyboardEvent<HTMLElement>) => {
		if (e.key === "Shift") capture();
	};
	const toolsLink =
		onOpenTools && (entry.callCount > 0 || entry.status === "in_progress" || hasBody) ? (
			<button type="button" className="inlineLink" onClick={onOpenTools}>
				{entry.callCount > 0 ? tr("查看执行过程 (%@)", entry.callCount) : tr("查看执行过程")}
			</button>
		) : null;

	return (
		<div className="turnBody">
			{(entry.prompt || quoted) && (
				<section className="turnSection turnInput" aria-label={tr("本轮输入")}>
					<div className="actions turnSectionHeader">
						<Icon name="user" />
						<h2>{tr("本轮输入")}</h2>
						<span className="muted">{tr(turnSources[entry.source])}</span>
					</div>
					{entry.prompt && (
						<Clamp watch={entry.prompt} contentClassName="turnPrompt">
							{entry.prompt}
						</Clamp>
					)}
					{quoted && <TurnCitation quoted={quoted} board={board} />}
				</section>
			)}
			<section className="turnSection" aria-label={sectionTitle}>
				<div className="actions turnSectionHeader">
					<AgentMark name={agent} />
					<h2>{sectionTitle}</h2>
					<span className="muted">{agentName(agent)}</span>
				</div>
				{Boolean(entry.error || retryError) && (
					<div className="errorNotice" role="alert">
						<Icon name="error" />
						<Problem error={retryError || entry.error} />
						{onRetry && (
							<Button type="button" className="inlineLink" busy={retrying} onClick={onRetry}>
								<Icon name="regenerate" />
								{tr("重试")}
							</Button>
						)}
					</div>
				)}
				{hasEvents ? (
					<>
						<ol
							className="eventFeed"
							id={"turn-" + entry.id}
							ref={setRoot}
							onMouseUp={handleMouseUp}
							onKeyUp={handleKeyUp}
						>
							{events.map((ev) => (
								<li key={ev.id} className="eventRow" data-kind={ev.kind}>
									<time data-quote-ignore>{date(ev.created)}</time>
									<span className="eventKind" data-quote-ignore>
										{tr(eventKinds[ev.kind])}
									</span>
									<span className="eventText">{ev.text}</span>
								</li>
							))}
						</ol>
						{entry.status === "in_progress" && (
							<div className="actions turnPending" role="status">
								<Loader active />
								<span>{tr("正在继续推进…")}</span>
								{toolsLink}
							</div>
						)}
						{!entry.error && !retryError && onRetry && (
							<div className="actions turnPending">
								<Button type="button" className="secondary" busy={retrying} onClick={onRetry}>
									<Icon name="regenerate" />
									{tr("重试")}
								</Button>
							</div>
						)}
					</>
				) : isCommentTurn ? (
					<div
						className="turnText"
						id={"turn-" + entry.id}
						ref={setRoot}
						onMouseUp={handleMouseUp}
						onKeyUp={handleKeyUp}
					>
						{entry.body && <Text body={entry.body} />}
						{!hasBody && !entry.error && entry.status === "in_progress" && (
							<p className="actions turnPending" role="status">
								<Loader active />
								{tr("等待回复…")}
							</p>
						)}
						{!hasBody && !entry.error && entry.status !== "in_progress" && (
							<p className="muted">{tr("本轮无文字回复")}</p>
						)}
					</div>
				) : entry.status === "in_progress" ? (
					<div className="turnEmptyState" role="status">
						<span className="actions turnPending">
							<Loader active />
							<span>{tr("正在推进，关键记录将实时同步")}</span>
						</span>
						{toolsLink}
					</div>
				) : (
					<div className="turnEmptyState">
						{!entry.error && !retryError && (
							<p className="muted">
								{entry.status === "interrupted"
									? tr("本轮在记录进展前已中断")
									: entry.status === "failed"
										? tr("本轮执行失败，暂无关键记录")
										: tr("本轮暂无关键记录")}
							</p>
						)}
						<div className="actions">
							{!entry.error && !retryError && onRetry && (
								<Button type="button" className="secondary" busy={retrying} onClick={onRetry}>
									<Icon name="regenerate" />
									{tr("重试")}
								</Button>
							)}
							{toolsLink}
						</div>
					</div>
				)}
			</section>
			{popup &&
				createPortal(
					<button
						className="quoteAction"
						style={{ left: popup.left, top: popup.top }}
						onMouseDown={(e) => e.preventDefault()}
						onClick={() => {
							comment(popup.target);
							window.getSelection()?.removeAllRanges();
							setPopup(undefined);
						}}
					>
						<Icon name="comment" />
						{tr("划词评论")}
					</button>,
					document.body,
				)}
		</div>
	);
}

export function TurnDetail({
	tab = "body",
	onTabChange,
	...props
}: TurnProps & { tab?: "body" | "tools"; onTabChange?: (tab: "body" | "tools") => void }) {
	const { entry } = props;
	const paper = useRef<HTMLDivElement>(null);
	const toolsTab = useRef<HTMLButtonElement>(null);
	function openTools() {
		// The panels share a scroller. A cached trace can inherit the end of a long log.
		paper.current?.scrollIntoView({ block: "start" });
		// activateOnFocus selects the tab and lets ArrowLeft return to the record.
		toolsTab.current?.focus({ preventScroll: true });
	}
	return (
		<div className="paper" ref={paper}>
			<div className="actions byline">
				<h1>{turnLabel(entry)}</h1>
				<span>{tr(turnSources[entry.source])}</span>
				<span className="bylineStatus" data-status={entry.status}>
					{turnStatus(entry)}
				</span>
				{entry.ended != null && entry.ended > entry.started && (
					<span>{formatDuration(entry.ended - entry.started)}</span>
				)}
				<time>{date(entry.created)}</time>
			</div>
			<Tabs.Root
				value={tab}
				onValueChange={(value) => {
					if (value === "body" || value === "tools") onTabChange?.(value);
				}}
			>
				<Tabs.List className="tabs turnTabs" aria-label={tr("轮次详情")} activateOnFocus>
					<Tabs.Tab value="body">{tr("执行记录")}</Tabs.Tab>
					<Tabs.Tab value="tools" ref={toolsTab}>
						{tr("执行过程")}
						{entry.callCount > 0 && <span className="tabCount">{entry.callCount}</span>}
					</Tabs.Tab>
					<Tabs.Indicator className="turnTabIndicator" />
				</Tabs.List>
				<Tabs.Panel value="body">
					<TurnBody {...props} onOpenTools={openTools} />
				</Tabs.Panel>
				<Tabs.Panel value="tools">
					<ToolTimeline entry={entry} />
				</Tabs.Panel>
			</Tabs.Root>
		</div>
	);
}
