import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LoaderName } from "@deernova/material/loaders";
import { useQuery } from "@tanstack/react-query";
import { api, type ExecutionTurn } from "../api";
import { tr, useLanguage } from "../i18n";
import { date, formatDuration, Icon, Loader, Problem, Text } from "../ui";
import {
	buildToolPreview,
	classifyTool,
	computeDiffRows,
	extractErrorReason,
	formatCallCount,
	formatRawCopyPayload,
	groupSteps,
	summarizeToolGroup,
	type ActionCategory,
	type DiffEntry,
	type PreviewField,
	type TraceResponse,
	type TraceStep,
} from "./traceFormat";
import "../styles/trajectory.css";

export const turnSources = {
	goal: "手动执行",
	comment: "评论触发",
	reminder: "定时触发",
} as const;

type ToolViewMode = "preview" | "json";
type Disclosure = { open: boolean; setOpen: (open: boolean) => void };
const TOOL_VIEW_KEY = "one-ide.tool-view";
const GROUP_PAGE_SIZE = 40;
const JSON_STRING_LIMIT = 200;
const JSON_COLLECTION_LIMIT = 50;

function readSavedToolView(): ToolViewMode {
	try {
		return localStorage.getItem(TOOL_VIEW_KEY) === "json" ? "json" : "preview";
	} catch {
		return "preview";
	}
}

function isStepLive(step: TraceStep): boolean {
	return step.status === "pending" || step.status === "in_progress";
}

function stepDurationMs(step: TraceStep, now: number): number | null {
	if (step.ended != null) return Math.max(0, step.ended - step.started);
	if (isStepLive(step)) return Math.max(0, now - step.started);
	return null;
}

function formatStepMeta(step: TraceStep, now: number): string {
	const ms = stepDurationMs(step, now);
	const elapsed = ms == null || (ms === 0 && step.ended != null) ? "" : formatDuration(ms);
	// Recovery stamps interrupted calls with an end time too.
	return step.status === "interrupted"
		? [tr("已中断"), elapsed].filter(Boolean).join(" ")
		: elapsed;
}

function liveActionLabel(step: TraceStep | undefined): {
	loader: LoaderName;
	label: string;
} {
	if (!step) return { loader: "working", label: tr("正在推进") };
	if (step.kind === "thought") return { loader: "thinking", label: tr("正在思考") };
	if (step.kind === "message") return { loader: "working", label: tr("正在生成回复") };
	const meta = classifyTool(step);
	let label: string;
	switch (meta.category) {
		case "goalQuery":
			label = tr("正在查询目标");
			break;
		case "run":
			label = tr("正在运行命令");
			break;
		case "read":
			label = tr("正在读取文件");
			break;
		case "edit":
		case "delete":
			label = tr("正在修改文件");
			break;
		case "search":
			label = tr("正在搜索");
			break;
		case "fetch":
			label = tr("正在获取网页");
			break;
		case "memory":
			label = tr("正在查询记忆");
			break;
		case "record":
			label = tr("正在记录进展");
			break;
		default:
			label = tr("正在调用工具");
			break;
	}
	return { loader: meta.loader, label };
}

function ExpandableFieldValue({ field }: { field: PreviewField }) {
	const [expanded, setExpanded] = useState(false);

	if (field.kind === "error") {
		return <dd>{field.value}</dd>;
	}
	if (field.kind === "muted") {
		return <dd className="is-muted">{field.value}</dd>;
	}
	if (field.tailLines != null || field.headLines != null) {
		const lines = field.value.split(/\r?\n/);
		const limit = field.tailLines ?? field.headLines ?? 20;
		const overflow = lines.length > limit;
		const shown =
			expanded || !overflow
				? field.value
				: field.tailLines != null
					? lines.slice(-limit).join("\n")
					: lines.slice(0, limit).join("\n");
		return (
			<dd className="is-code">
				<div>{shown}</div>
				{overflow && (
					<button type="button" className="dn-tool-more" onClick={() => setExpanded(!expanded)}>
						{expanded ? tr("收起") : tr("展开全部（%@ 行）", lines.length)}
					</button>
				)}
			</dd>
		);
	}
	const isLong = field.value.length > 140 || field.value.split(/\r?\n/).length > 2;
	if (field.kind === "code") {
		return (
			<dd className="is-code">
				<div className={!expanded && isLong ? "dn-tool-clamp" : undefined}>{field.value}</div>
				{isLong && (
					<button type="button" className="dn-tool-more" onClick={() => setExpanded(!expanded)}>
						{expanded ? tr("收起") : tr("展开全部（%@ 字）", field.value.length)}
					</button>
				)}
			</dd>
		);
	}
	return (
		<dd>
			<div className={!expanded && isLong ? "dn-tool-clamp" : undefined}>{field.value}</div>
			{isLong && (
				<button type="button" className="dn-tool-more" onClick={() => setExpanded(!expanded)}>
					{expanded ? tr("收起") : tr("展开全部（%@ 字）", field.value.length)}
				</button>
			)}
		</dd>
	);
}

function DiffBlock({ diff }: { diff: DiffEntry }) {
	const [expanded, setExpanded] = useState(false);
	const rows = useMemo(
		() => computeDiffRows(diff.oldText, diff.newText),
		[diff.oldText, diff.newText],
	);
	if (!rows.length) return null;
	const overflow = rows.length > 20;
	const shown = expanded || !overflow ? rows : rows.slice(0, 20);
	return (
		<div className="dn-diff-wrap">
			{diff.path && <div className="dn-diff-path">{diff.path}</div>}
			<div className="dn-diff">
				{shown.map((row, idx) => (
					<div key={idx} className={"dn-diff-line is-" + row.kind}>
						<span className="dn-diff-sign">
							{row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}
						</span>
						<span className="dn-diff-text">{row.text || " "}</span>
					</div>
				))}
			</div>
			{overflow && (
				<button type="button" className="dn-tool-more" onClick={() => setExpanded(!expanded)}>
					{expanded ? tr("收起") : tr("展开全部（%@ 行）", rows.length)}
				</button>
			)}
		</div>
	);
}

function JsonStringToken({ value }: { value: string }) {
	const [expanded, setExpanded] = useState(false);
	if (value.length <= JSON_STRING_LIMIT) {
		return <>{JSON.stringify(value)}</>;
	}
	if (expanded) {
		return (
			<>
				{JSON.stringify(value)}
				<button type="button" className="dn-tool-more" onClick={() => setExpanded(false)}>
					{tr("收起")}
				</button>
			</>
		);
	}
	const preview = JSON.stringify(value.slice(0, JSON_STRING_LIMIT) + "…");
	return (
		<>
			{preview}
			<button type="button" className="dn-tool-more" onClick={() => setExpanded(true)}>
				{tr("展开 %@ 字", value.length)}
			</button>
		</>
	);
}

function JsonArrayNode({
	items,
	indent,
	keyPrefix,
}: {
	items: unknown[];
	indent: number;
	keyPrefix: string;
}) {
	const [limit, setLimit] = useState(JSON_COLLECTION_LIMIT);
	const pad = "  ".repeat(indent);
	const childPad = "  ".repeat(indent + 1);
	const shown = items.slice(0, limit);
	const remaining = items.length - shown.length;
	return (
		<>
			<span className="dn-json-punct">[</span>
			{"\n"}
			{shown.map((item, i) => (
				<span key={keyPrefix + "-" + i}>
					{childPad}
					{renderJsonNode(item, indent + 1, `${keyPrefix}.${i}`)}
					{(i < shown.length - 1 || remaining > 0) && <span className="dn-json-punct">,</span>}
					{"\n"}
				</span>
			))}
			{remaining > 0 && (
				<span>
					{childPad}
					<button
						type="button"
						className="dn-tool-more"
						onClick={() => setLimit((n) => n + JSON_COLLECTION_LIMIT)}
					>
						{tr("显示更多")} ({tr("%@ 项", remaining)})
					</button>
					{"\n"}
				</span>
			)}
			{pad}
			<span className="dn-json-punct">]</span>
		</>
	);
}

function JsonObjectNode({
	entries,
	indent,
	keyPrefix,
}: {
	entries: [string, unknown][];
	indent: number;
	keyPrefix: string;
}) {
	const [limit, setLimit] = useState(JSON_COLLECTION_LIMIT);
	const pad = "  ".repeat(indent);
	const childPad = "  ".repeat(indent + 1);
	const shown = entries.slice(0, limit);
	const remaining = entries.length - shown.length;
	return (
		<>
			<span className="dn-json-punct">{"{"}</span>
			{"\n"}
			{shown.map(([k, v], i) => (
				<span key={keyPrefix + "-" + k}>
					{childPad}
					<span className="dn-json-key">{JSON.stringify(k)}</span>
					<span className="dn-json-punct">: </span>
					{renderJsonNode(v, indent + 1, `${keyPrefix}.${k}`)}
					{(i < shown.length - 1 || remaining > 0) && <span className="dn-json-punct">,</span>}
					{"\n"}
				</span>
			))}
			{remaining > 0 && (
				<span>
					{childPad}
					<button
						type="button"
						className="dn-tool-more"
						onClick={() => setLimit((n) => n + JSON_COLLECTION_LIMIT)}
					>
						{tr("显示更多")} ({tr("%@ 项", remaining)})
					</button>
					{"\n"}
				</span>
			)}
			{pad}
			<span className="dn-json-punct">{"}"}</span>
		</>
	);
}

function renderJsonNode(value: unknown, indent: number, keyPrefix: string): ReactNode {
	if (value === null) return "null";
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (typeof value === "string") return <JsonStringToken value={value} />;
	if (Array.isArray(value)) {
		if (value.length === 0) return <span className="dn-json-punct">[]</span>;
		return <JsonArrayNode items={value} indent={indent} keyPrefix={keyPrefix} />;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) return <span className="dn-json-punct">{"{}"}</span>;
		return <JsonObjectNode entries={entries} indent={indent} keyPrefix={keyPrefix} />;
	}
	return String(value);
}

function ToolDetail({
	step,
	rawName,
	category,
	viewMode,
	onViewModeChange,
}: {
	step: TraceStep;
	rawName: string;
	category: ActionCategory;
	viewMode: ToolViewMode;
	onViewModeChange: (mode: ToolViewMode) => void;
}) {
	const lang = useLanguage();
	const [copied, setCopied] = useState(false);
	const copyTimer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(copyTimer.current), []);

	const preview = useMemo(() => {
		void lang;
		return buildToolPreview(step, category);
	}, [step, category, lang]);
	const inputJsonNode = useMemo(
		() =>
			viewMode === "json" && preview.parsedInput !== undefined
				? renderJsonNode(preview.parsedInput, 0, "in")
				: null,
		[viewMode, preview.parsedInput],
	);
	const outputJsonNode = useMemo(
		() =>
			viewMode === "json" && preview.parsedOutput !== undefined
				? renderJsonNode(preview.parsedOutput, 0, "out")
				: null,
		[viewMode, preview.parsedOutput],
	);
	const hasPreview =
		preview.inputFields.length > 0 || preview.outputFields.length > 0 || preview.diffs.length > 0;
	const hasRaw = preview.parsedInput !== undefined || preview.parsedOutput !== undefined;

	function copyRaw() {
		const payload = formatRawCopyPayload(step, preview.parsedInput, preview.parsedOutput);
		void navigator.clipboard
			?.writeText(payload)
			.then(() => {
				setCopied(true);
				window.clearTimeout(copyTimer.current);
				copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
			})
			.catch(() => {});
	}

	return (
		<div className="dn-tool">
			<div className="dn-tool-head">
				<span className="dn-tool-name" title={`${rawName}  ${date(step.started)}`}>
					{rawName || tr("工具")}
				</span>
				<div className="dn-tool-view" role="group" aria-label={tr("显示方式")}>
					<button
						type="button"
						aria-pressed={viewMode === "preview"}
						onClick={() => onViewModeChange("preview")}
					>
						{tr("预览")}
					</button>
					<button
						type="button"
						aria-pressed={viewMode === "json"}
						onClick={() => onViewModeChange("json")}
					>
						JSON
					</button>
				</div>
				<button
					type="button"
					className="dn-icon-button"
					aria-label={copied ? tr("已复制") : tr("复制原始数据")}
					title={copied ? tr("已复制") : tr("复制原始数据")}
					onClick={copyRaw}
				>
					<Icon name={copied ? "check" : "copy"} />
				</button>
			</div>

			{!hasPreview && !hasRaw ? (
				<p className="dn-tool-empty">{tr("无输入输出详情")}</p>
			) : viewMode === "preview" ? (
				!hasPreview ? (
					<p className="dn-tool-empty">{tr("无输入输出详情")}</p>
				) : (
					<>
						{preview.inputFields.length > 0 && (
							<dl className="dn-tool-fields">
								{preview.inputFields.map((field) => (
									<div key={field.key} className="dn-tool-row">
										<dt title={field.label}>{field.label}</dt>
										<ExpandableFieldValue field={field} />
									</div>
								))}
							</dl>
						)}
						{(preview.outputFields.length > 0 || preview.diffs.length > 0) && (
							<dl className="dn-tool-fields">
								{preview.outputFields.map((field) => (
									<div key={field.key} className="dn-tool-row">
										<dt
											className={field.kind === "error" ? "is-error" : undefined}
											title={field.label}
										>
											{field.label}
										</dt>
										<ExpandableFieldValue field={field} />
									</div>
								))}
								{preview.diffs.map((diff, idx) => (
									<div key={"diff-" + idx} className="dn-tool-row">
										<dt>{tr("改动")}</dt>
										<dd>
											<DiffBlock diff={diff} />
										</dd>
									</div>
								))}
							</dl>
						)}
					</>
				)
			) : (
				<>
					{inputJsonNode != null && (
						<>
							<span className="dn-tool-label">{tr("输入")}</span>
							<pre className="dn-json">{inputJsonNode}</pre>
						</>
					)}
					{outputJsonNode != null && (
						<>
							<span className="dn-tool-label">{tr("输出")}</span>
							<pre className="dn-json">{outputJsonNode}</pre>
						</>
					)}
				</>
			)}
		</div>
	);
}

function StepRow({
	step,
	now,
	viewMode,
	onViewModeChange,
}: {
	step: TraceStep;
	now: number;
	viewMode: ToolViewMode;
	onViewModeChange: (mode: ToolViewMode) => void;
}) {
	const lang = useLanguage();
	const [open, setOpen] = useState(false);
	const meta = useMemo(() => {
		void lang;
		return classifyTool(step);
	}, [step, lang]);
	const errorReason = useMemo(() => {
		void lang;
		return extractErrorReason(step);
	}, [step, lang]);
	const hasDetail = !!(step.input.trim() || step.output.trim());
	const summaryText = useMemo(() => {
		const redundant = step.title === step.name || meta.rawName.endsWith("/" + step.title);
		const base = step.summary || (redundant ? "" : step.title);
		if (step.status === "failed" && errorReason) {
			if (!base) return errorReason;
			if (base.includes(errorReason)) return base;
			return `${base}：${errorReason}`;
		}
		return base;
	}, [step.summary, step.title, step.name, meta.rawName, step.status, errorReason]);
	const stateClass =
		step.status === "completed"
			? "is-success"
			: step.status === "failed"
				? "is-failed"
				: step.status === "interrupted"
					? "is-skipped"
					: "is-running";
	const metaText = formatStepMeta(step, now);

	const spokenStatus = {
		completed: tr("已完成"),
		failed: tr("失败"),
		pending: tr("等待中"),
		in_progress: tr("执行中"),
		interrupted: undefined, // Already present in the elapsed time.
	}[step.status];
	const glyph = (
		<span
			className="dn-step-glyph"
			role={spokenStatus ? "img" : undefined}
			aria-label={spokenStatus}
			aria-hidden={!spokenStatus}
		>
			{isStepLive(step) ? (
				<Loader name="spinner" />
			) : (
				<Icon
					name={
						step.status === "completed" ? "success" : step.status === "failed" ? "error" : "skipped"
					}
				/>
			)}
		</span>
	);

	if (!hasDetail) {
		return (
			<div className={"dn-step " + stateClass}>
				{glyph}
				<span className="dn-step-name">{meta.verb}</span>
				{summaryText && (
					<span className="dn-step-summary" title={summaryText}>
						{summaryText}
					</span>
				)}
				{metaText && <span className="dn-step-meta">{metaText}</span>}
			</div>
		);
	}

	return (
		<details className="dn-step-item" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary className={"dn-step " + stateClass}>
				{glyph}
				<span className="dn-step-name">{meta.verb}</span>
				{summaryText && (
					<span className="dn-step-summary" title={summaryText}>
						{summaryText}
					</span>
				)}
				{metaText && <span className="dn-step-meta">{metaText}</span>}
			</summary>
			{open && (
				<ToolDetail
					step={step}
					rawName={meta.rawName}
					category={meta.category}
					viewMode={viewMode}
					onViewModeChange={onViewModeChange}
				/>
			)}
		</details>
	);
}

function ThinkingBlock({
	step,
	now,
	open,
	setOpen,
}: Disclosure & {
	step: TraceStep;
	now: number;
}) {
	const live = isStepLive(step);
	const ms = stepDurationMs(step, now);
	const label = live
		? tr("正在思考")
		: ms != null && ms >= 1000
			? tr("已思考 %@", formatDuration(ms, true))
			: tr("思考过程");
	return (
		<details className="dn-activity" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary>
				<Icon name="thinking" />
				<span>{label}</span>
				<Icon name="chevron-right" />
			</summary>
			{open && (
				<div className="dn-thinking">
					{step.output.trim() ? (
						<Text body={step.output} />
					) : (
						<p className="muted">{tr("正在思考")}</p>
					)}
				</div>
			)}
		</details>
	);
}

function ToolGroupBlock({
	steps,
	now,
	open,
	setOpen,
	visibleCount,
	showMore,
	onlyFailed,
	viewMode,
	onViewModeChange,
}: Disclosure & {
	steps: TraceStep[];
	now: number;
	visibleCount: number;
	showMore: () => void;
	onlyFailed: boolean;
	viewMode: ToolViewMode;
	onViewModeChange: (mode: ToolViewMode) => void;
}) {
	const lang = useLanguage();
	const summary = useMemo(() => {
		void lang;
		return summarizeToolGroup(steps);
	}, [steps, lang]);
	const failed = useMemo(() => steps.filter((s) => s.status === "failed").length, [steps]);
	const interrupted = useMemo(
		() => steps.filter((s) => s.status === "interrupted").length,
		[steps],
	);
	const shown = onlyFailed ? steps : steps.slice(0, visibleCount);
	const remaining = steps.length - shown.length;

	return (
		<details className="dn-activity" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary>
				<Icon name="tool" />
				<span>{summary}</span>
				{failed > 0 && !onlyFailed && (
					<span className="dn-activity-failed">{tr("%@ 次失败", failed)}</span>
				)}
				{interrupted > 0 && <span className="muted">{tr("%@ 次中断", interrupted)}</span>}
				<Icon name="chevron-right" />
			</summary>
			{open && (
				<div className="dn-steps">
					{shown.map((step) => (
						<StepRow
							key={step.id}
							step={step}
							now={now}
							viewMode={viewMode}
							onViewModeChange={onViewModeChange}
						/>
					))}
					{remaining > 0 && (
						<button type="button" className="dn-tool-more dn-steps-more" onClick={showMore}>
							{tr("显示其余 %@ 步", remaining)}
						</button>
					)}
				</div>
			)}
		</details>
	);
}

export function ToolTimeline({ entry }: { entry: ExecutionTurn }) {
	// Filtering unmounts whole groups. Keep the unfiltered view and its pages scoped to this turn.
	const [defaultOpen, setDefaultOpen] = useState(false);
	const [openBlocks, setOpenBlocks] = useState<Record<string, boolean>>({});
	const [limits, setLimits] = useState<Record<string, number>>({});
	const [failureBlocks, setFailureBlocks] = useState<Record<string, boolean> | null>(null);
	const onlyFailed = failureBlocks !== null;
	const [viewMode, setViewMode] = useState<ToolViewMode>(readSavedToolView);
	const [tickNow, setTickNow] = useState(() => Date.now());

	const data = useQuery({
		queryKey: ["tools", entry.id],
		queryFn: () => api<TraceResponse>("/turns/trace?turn=" + encodeURIComponent(entry.id)),
		refetchInterval: (q) => {
			if (q.state.status === "error") return false;
			const turn = q.state.data?.turns[0];
			const hasLive =
				turn?.status === "in_progress" ||
				turn?.steps.some(isStepLive) ||
				entry.status === "in_progress";
			return hasLive ? 1000 : false;
		},
	});

	const turn = data.data?.turns[0];
	const steps = turn?.steps ?? [];
	const live =
		entry.status === "in_progress" || turn?.status === "in_progress" || steps.some(isStepLive);

	useEffect(() => {
		if (!live) return;
		setTickNow(Date.now());
		const timer = window.setInterval(() => setTickNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [live]);

	const serverNow = data.data?.now;
	const now =
		serverNow != null
			? live && data.dataUpdatedAt > 0
				? serverNow + Math.max(0, tickNow - data.dataUpdatedAt)
				: serverNow
			: tickNow;
	const toolSteps = useMemo(() => steps.filter((s) => s.kind === "tool"), [steps]);
	const failedCount = useMemo(
		() => toolSteps.filter((s) => s.status === "failed").length,
		[toolSteps],
	);
	const interruptedCount = useMemo(
		() => toolSteps.filter((s) => s.status === "interrupted").length,
		[toolSteps],
	);
	const blocks = useMemo(() => groupSteps(steps, onlyFailed), [steps, onlyFailed]);
	const expandable = blocks.filter((block) => block.type !== "message");
	const hasExpandable = expandable.length > 0;
	const allOpen = expandable.every((block) => openBlocks[block.id] ?? defaultOpen);

	useEffect(() => {
		if (failedCount === 0) setFailureBlocks(null);
	}, [failedCount]);

	function disclosure(id: string): Disclosure {
		const open = onlyFailed ? (failureBlocks[id] ?? true) : (openBlocks[id] ?? defaultOpen);
		return {
			open,
			setOpen(value) {
				if (value === open) return;
				if (onlyFailed) {
					setFailureBlocks((prev) => prev && { ...prev, [id]: value });
				} else {
					setOpenBlocks((prev) => ({ ...prev, [id]: value }));
				}
			},
		};
	}

	function updateViewMode(next: ToolViewMode) {
		setViewMode(next);
		try {
			localStorage.setItem(TOOL_VIEW_KEY, next);
		} catch {
			// ignore storage errors
		}
	}

	const activeStep = useMemo(() => {
		for (let i = steps.length - 1; i >= 0; i--) {
			if (isStepLive(steps[i])) return steps[i];
		}
		return undefined;
	}, [steps]);
	const runningInfo = liveActionLabel(activeStep);
	const runningElapsed = activeStep
		? Math.max(0, now - activeStep.started)
		: turn
			? Math.max(0, now - turn.started)
			: 0;

	return (
		<section className="process" aria-label={tr("执行过程")}>
			{data.isPending ? (
				<Loader />
			) : data.error ? (
				<div className="processError">
					<Problem error={data.error} />
					<button type="button" className="secondary" onClick={() => data.refetch()}>
						{tr("重试")}
					</button>
				</div>
			) : steps.length === 0 && !live ? (
				entry.body.trim() ? (
					<div className="processMessage">
						<Text body={entry.body} />
					</div>
				) : (
					<p className="muted">{tr("尚无执行过程")}</p>
				)
			) : (
				<>
					{(toolSteps.length > 0 || hasExpandable) && (
						<div className="processBar">
							<div className="processStats">
								{toolSteps.length > 0 && <span>{formatCallCount(toolSteps.length)}</span>}
								{failedCount > 0 && (
									<span className="processFailedCount">{tr("%@ 次失败", failedCount)}</span>
								)}
								{interruptedCount > 0 && <span>{tr("%@ 次中断", interruptedCount)}</span>}
							</div>
							<div className="processControls">
								{failedCount > 0 && (
									<button
										type="button"
										className="processFilter"
										aria-pressed={onlyFailed}
										onClick={() => setFailureBlocks(onlyFailed ? null : {})}
									>
										{tr("只看失败 (%@)", failedCount)}
									</button>
								)}
								{hasExpandable && !onlyFailed && (
									<button
										type="button"
										className="processToggle"
										onClick={() => {
											setDefaultOpen(!allOpen);
											setOpenBlocks({});
										}}
									>
										{allOpen ? tr("全部收起") : tr("全部展开")}
									</button>
								)}
							</div>
						</div>
					)}

					<div className="processStream">
						{blocks.map((block) => {
							if (block.type === "thought") {
								return (
									<ThinkingBlock
										key={block.id}
										step={block.step}
										now={now}
										{...disclosure(block.id)}
									/>
								);
							}
							if (block.type === "tools") {
								return (
									<ToolGroupBlock
										key={block.id}
										steps={block.steps}
										now={now}
										{...disclosure(block.id)}
										visibleCount={limits[block.id] ?? GROUP_PAGE_SIZE}
										showMore={() =>
											setLimits((prev) => ({
												...prev,
												[block.id]: (prev[block.id] ?? GROUP_PAGE_SIZE) + GROUP_PAGE_SIZE,
											}))
										}
										onlyFailed={onlyFailed}
										viewMode={viewMode}
										onViewModeChange={updateViewMode}
									/>
								);
							}
							return (
								<div key={block.id} className="processMessage">
									<Text body={block.step.output} />
								</div>
							);
						})}

						{live && (
							<div className="dn-running" role="status">
								<Loader active name={runningInfo.loader} />
								<span>{runningInfo.label}</span>
								{runningElapsed >= 1000 && (
									<span className="dn-running-time">{formatDuration(runningElapsed, true)}</span>
								)}
							</div>
						)}
					</div>
				</>
			)}
		</section>
	);
}
