import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ExecutionTurn } from "../api";
import { language, tr } from "../i18n";
import { formatDuration, Icon, Loader, Problem, Text } from "../ui";
import {
	buildToolPreview,
	classifyTool,
	computeDiffRows,
	extractErrorReason,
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
const TOOL_VIEW_KEY = "one-ide.tool-view";
const GROUP_PAGE_SIZE = 40;
const JSON_STRING_LIMIT = 200;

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
	if (step.status === "interrupted" && step.ended == null) return tr("已中断");
	const ms = stepDurationMs(step, now);
	if (ms == null) return "";
	if (ms === 0 && step.ended != null) return "";
	return formatDuration(ms);
}

function formatStepClock(ms: number): string {
	return new Date(ms).toLocaleTimeString(language, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	});
}

function liveActionLabel(step: TraceStep | undefined): {
	loader: "thinking" | "reading" | "searching" | "writing" | "working";
	label: string;
} {
	if (!step) return { loader: "working", label: tr("正在推进") };
	if (step.kind === "thought") return { loader: "thinking", label: tr("正在思考") };
	if (step.kind === "message") return { loader: "working", label: tr("正在生成回复") };
	const meta = classifyTool(step);
	switch (meta.category) {
		case "run":
			return { loader: "working", label: tr("正在运行命令") };
		case "read":
			return { loader: "reading", label: tr("正在读取文件") };
		case "edit":
		case "delete":
			return { loader: "writing", label: tr("正在修改文件") };
		case "search":
			return { loader: "searching", label: tr("正在搜索") };
		case "fetch":
			return { loader: "reading", label: tr("正在获取网页") };
		case "memory":
			return { loader: "searching", label: tr("正在查询记忆") };
		case "record":
			return { loader: "writing", label: tr("正在记录进展") };
		default:
			return { loader: "working", label: tr("正在调用工具") };
	}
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
	const rows = useMemo(() => computeDiffRows(diff.oldText, diff.newText), [diff]);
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

function renderJsonNode(value: unknown, indent: number, keyPrefix: string): ReactNode {
	if (value === null) return "null";
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (typeof value === "string") return <JsonStringToken value={value} />;
	const pad = "  ".repeat(indent);
	const childPad = "  ".repeat(indent + 1);
	if (Array.isArray(value)) {
		if (value.length === 0) return <span className="dn-json-punct">[]</span>;
		return (
			<>
				<span className="dn-json-punct">[</span>
				{"\n"}
				{value.map((item, i) => (
					<span key={keyPrefix + "-" + i}>
						{childPad}
						{renderJsonNode(item, indent + 1, `${keyPrefix}.${i}`)}
						{i < value.length - 1 && <span className="dn-json-punct">,</span>}
						{"\n"}
					</span>
				))}
				{pad}
				<span className="dn-json-punct">]</span>
			</>
		);
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) return <span className="dn-json-punct">{"{}"}</span>;
		return (
			<>
				<span className="dn-json-punct">{"{"}</span>
				{"\n"}
				{entries.map(([k, v], i) => (
					<span key={keyPrefix + "-" + k}>
						{childPad}
						<span className="dn-json-key">{JSON.stringify(k)}</span>
						<span className="dn-json-punct">: </span>
						{renderJsonNode(v, indent + 1, `${keyPrefix}.${k}`)}
						{i < entries.length - 1 && <span className="dn-json-punct">,</span>}
						{"\n"}
					</span>
				))}
				{pad}
				<span className="dn-json-punct">{"}"}</span>
			</>
		);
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
	const [copied, setCopied] = useState(false);
	const preview = useMemo(() => buildToolPreview(step, category), [step, category]);
	const hasInput = preview.inputFields.length > 0 || preview.parsedInput !== undefined;
	const hasOutput =
		preview.outputFields.length > 0 ||
		preview.diffs.length > 0 ||
		preview.parsedOutput !== undefined;

	function copyRaw() {
		void navigator.clipboard?.writeText(preview.rawCopyText).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		});
	}

	return (
		<div className="dn-tool">
			<div className="dn-tool-head">
				<span className="dn-tool-name" title={`${rawName}  ${formatStepClock(step.started)}`}>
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

			{!hasInput && !hasOutput ? (
				<p className="dn-tool-empty">{tr("无输入输出详情")}</p>
			) : viewMode === "preview" ? (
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
			) : (
				<>
					{preview.parsedInput !== undefined && (
						<>
							<span className="dn-tool-label">{tr("输入")}</span>
							<pre className="dn-json">{renderJsonNode(preview.parsedInput, 0, "in")}</pre>
						</>
					)}
					{preview.parsedOutput !== undefined && (
						<>
							<span className="dn-tool-label">{tr("输出")}</span>
							<pre className="dn-json">{renderJsonNode(preview.parsedOutput, 0, "out")}</pre>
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
	const [open, setOpen] = useState(false);
	const meta = useMemo(() => classifyTool(step), [step]);
	const errorReason = useMemo(() => extractErrorReason(step), [step]);
	const hasDetail = !!(step.input || step.output);
	const summaryText = useMemo(() => {
		const base = step.summary || (step.title && step.title !== step.name ? step.title : "");
		if (step.status === "failed" && errorReason) {
			if (!base) return errorReason;
			if (base.includes(errorReason)) return base;
			return `${base}：${errorReason}`;
		}
		return base;
	}, [step.summary, step.title, step.name, step.status, errorReason]);
	const stateClass =
		step.status === "completed"
			? "is-success"
			: step.status === "failed"
				? "is-failed"
				: step.status === "interrupted"
					? "is-skipped"
					: "is-running";
	const metaText = formatStepMeta(step, now);

	const glyph = isStepLive(step) ? (
		<span className="dn-step-glyph">
			<Loader name="spinner" />
		</span>
	) : step.status === "completed" ? (
		<span className="dn-step-glyph">
			<Icon name="success" />
		</span>
	) : step.status === "failed" ? (
		<span className="dn-step-glyph">
			<Icon name="error" />
		</span>
	) : (
		<span className="dn-step-glyph">
			<Icon name="skipped" />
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
	forcedOpen,
}: {
	step: TraceStep;
	now: number;
	forcedOpen?: boolean;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (forcedOpen !== undefined) setOpen(forcedOpen);
	}, [forcedOpen]);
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
	forcedOpen,
	onlyFailed,
	viewMode,
	onViewModeChange,
}: {
	steps: TraceStep[];
	now: number;
	forcedOpen?: boolean;
	onlyFailed: boolean;
	viewMode: ToolViewMode;
	onViewModeChange: (mode: ToolViewMode) => void;
}) {
	const [open, setOpen] = useState(onlyFailed);
	const [visibleCount, setVisibleCount] = useState(GROUP_PAGE_SIZE);
	useEffect(() => {
		if (onlyFailed) setOpen(true);
		else if (forcedOpen !== undefined) setOpen(forcedOpen);
	}, [forcedOpen, onlyFailed]);

	const summary = useMemo(() => summarizeToolGroup(steps), [steps]);
	const failed = useMemo(() => steps.filter((s) => s.status === "failed").length, [steps]);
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
						<button
							type="button"
							className="dn-tool-more dn-steps-more"
							onClick={() => setVisibleCount((n) => n + GROUP_PAGE_SIZE)}
						>
							{tr("显示其余 %@ 步", remaining)}
						</button>
					)}
				</div>
			)}
		</details>
	);
}

export function ToolTimeline({ entry }: { entry: ExecutionTurn }) {
	const [onlyFailed, setOnlyFailed] = useState(false);
	const [expandAll, setExpandAll] = useState<boolean | undefined>(undefined);
	const [viewMode, setViewMode] = useState<ToolViewMode>(readSavedToolView);
	const [tickNow, setTickNow] = useState(() => Date.now());

	const data = useQuery({
		queryKey: ["tools", entry.id],
		queryFn: () => api<TraceResponse>("/turns/trace?turn=" + encodeURIComponent(entry.id)),
		refetchInterval: (q) => {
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

	const now = live ? Math.max(data.data?.now ?? 0, tickNow) : (data.data?.now ?? tickNow);
	const toolSteps = useMemo(() => steps.filter((s) => s.kind === "tool"), [steps]);
	const failedCount = useMemo(
		() => toolSteps.filter((s) => s.status === "failed").length,
		[toolSteps],
	);
	const hasExpandable = useMemo(
		() => steps.some((s) => s.kind === "thought" || s.kind === "tool"),
		[steps],
	);
	const blocks = useMemo(() => groupSteps(steps, onlyFailed), [steps, onlyFailed]);

	useEffect(() => {
		if (failedCount === 0 && onlyFailed) setOnlyFailed(false);
	}, [failedCount, onlyFailed]);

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
								{toolSteps.length > 0 && <span>{tr("%@ 次调用", toolSteps.length)}</span>}
								{failedCount > 0 && (
									<span className="processFailedCount">{tr("%@ 次失败", failedCount)}</span>
								)}
							</div>
							<div className="processControls">
								{failedCount > 0 && (
									<button
										type="button"
										className="processFilter"
										aria-pressed={onlyFailed}
										onClick={() => setOnlyFailed(!onlyFailed)}
									>
										{tr("只看失败 (%@)", failedCount)}
									</button>
								)}
								{hasExpandable && !onlyFailed && (
									<button
										type="button"
										className="processToggle"
										onClick={() => setExpandAll((prev) => !(prev === true))}
									>
										{expandAll ? tr("全部收起") : tr("全部展开")}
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
										forcedOpen={expandAll}
									/>
								);
							}
							if (block.type === "tools") {
								return (
									<ToolGroupBlock
										key={block.id}
										steps={block.steps}
										now={now}
										forcedOpen={expandAll}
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
