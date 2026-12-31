import type { LoaderName } from "@deernova/material/loaders";
import type { ExecutionTurn } from "../api";
import { language, tr } from "../i18n";

export type TraceStepKind = "thought" | "message" | "tool";
export type TraceStatus = "pending" | "in_progress" | "completed" | "failed" | "interrupted";

export interface TraceStep {
	id: number;
	seq: number;
	kind: TraceStepKind;
	call: string;
	name: string;
	title: string;
	toolKind: string;
	status: TraceStatus;
	summary: string;
	input: string;
	output: string;
	started: number;
	ended: number | null;
}

export interface TraceTurn {
	id: string;
	number: number;
	source: ExecutionTurn["source"];
	status: ExecutionTurn["status"];
	started: number;
	ended: number | null;
	steps: TraceStep[];
}

export interface TraceResponse {
	now: number;
	turns: TraceTurn[];
}

export type ActionCategory =
	| "goalQuery"
	| "run"
	| "read"
	| "edit"
	| "delete"
	| "search"
	| "fetch"
	| "record"
	| "memory"
	| "other";

export interface ToolMeta {
	category: ActionCategory;
	verb: string;
	rawName: string;
	loader: LoaderName;
}

export type ProcessBlock =
	| { type: "thought"; id: string; step: TraceStep }
	| { type: "message"; id: string; step: TraceStep }
	| { type: "tools"; id: string; steps: TraceStep[] };

export interface DiffEntry {
	path: string;
	oldText?: string;
	newText: string;
}

export interface PreviewField {
	key: string;
	label: string;
	value: string;
	kind: "text" | "code" | "muted" | "error";
	tailLines?: number;
	headLines?: number;
}

export interface ToolPreviewData {
	inputFields: PreviewField[];
	outputFields: PreviewField[];
	diffs: DiffEntry[];
	parsedInput: unknown;
	parsedOutput: unknown;
}

export function formatRawCopyPayload(
	step: TraceStep,
	parsedInput: unknown,
	parsedOutput: unknown,
): string {
	const rawBundle: Record<string, unknown> = {
		tool: normalizeRawToolName(step.name, step.title, step.toolKind),
		status: step.status,
	};
	if (parsedInput !== undefined) rawBundle.input = parsedInput;
	if (parsedOutput !== undefined) rawBundle.output = parsedOutput;
	return JSON.stringify(rawBundle, null, 2);
}

export function normalizeRawToolName(name: string, title: string, toolKind: string): string {
	const raw = (name || title || toolKind || "").trim();
	if (!raw) return "";
	if (raw.startsWith("mcp__")) {
		const rest = raw.slice(5);
		const sep = rest.indexOf("__");
		if (sep > 0) return rest.slice(0, sep) + "/" + rest.slice(sep + 2);
	}
	return raw;
}

function humanizeUnknownName(raw: string): string {
	const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	const clean = tail.replace(/[_-]+/g, " ").trim();
	if (!clean) return tr("调用");
	return clean.length > 18 ? clean.slice(0, 17) + "…" : clean;
}

function classifyBuiltinText(low: string, rawName: string): ToolMeta | null {
	if (low.includes("upsert_key_result")) {
		return { category: "record", verb: tr("更新结果"), rawName, loader: "writing" };
	}
	if (low.includes("set_goal_summary")) {
		return { category: "record", verb: tr("刷新摘要"), rawName, loader: "writing" };
	}
	if (low.includes("record_event") || low.includes("add_comment")) {
		return { category: "record", verb: tr("记录"), rawName, loader: "writing" };
	}
	if (low.includes("memory_recall")) {
		return { category: "memory", verb: tr("记忆"), rawName, loader: "searching" };
	}
	if (low.includes("memory_remember") || low.includes("memory_forget") || low.includes("memoryh")) {
		return { category: "memory", verb: tr("记忆"), rawName, loader: "writing" };
	}
	return null;
}

function classifyGenericText(low: string, rawName: string): ToolMeta | null {
	if (/\b(exec_command|exec|bash|shell|run_command|terminal|command)\b/.test(low)) {
		return { category: "run", verb: tr("运行"), rawName, loader: "working" };
	}
	if (/\b(read|view_file|cat|open_file|read_file)\b/.test(low)) {
		return { category: "read", verb: tr("读取"), rawName, loader: "reading" };
	}
	if (/\b(edit|write|patch|apply_patch|replace_file|write_to_file|create_file)\b/.test(low)) {
		return { category: "edit", verb: tr("修改"), rawName, loader: "writing" };
	}
	if (/\b(delete|remove|rm)\b/.test(low)) {
		return { category: "delete", verb: tr("删除"), rawName, loader: "writing" };
	}
	if (/\b(search|grep|glob|find|web_search|websearch|ripgrep|list_dir)\b/.test(low)) {
		return { category: "search", verb: tr("搜索"), rawName, loader: "searching" };
	}
	if (/\b(fetch|web_fetch|webfetch|read_url|http)\b/.test(low)) {
		return { category: "fetch", verb: tr("获取"), rawName, loader: "reading" };
	}
	return null;
}

function classifyToolKind(kind: string, rawName: string): ToolMeta | null {
	switch (kind) {
		case "execute":
			return { category: "run", verb: tr("运行"), rawName, loader: "working" };
		case "read":
			return { category: "read", verb: tr("读取"), rawName, loader: "reading" };
		case "edit":
		case "move":
			return { category: "edit", verb: tr("修改"), rawName, loader: "writing" };
		case "delete":
			return { category: "delete", verb: tr("删除"), rawName, loader: "writing" };
		case "search":
			return { category: "search", verb: tr("搜索"), rawName, loader: "searching" };
		case "fetch":
			return { category: "fetch", verb: tr("获取"), rawName, loader: "reading" };
		default:
			return null;
	}
}

export function classifyTool(step: TraceStep): ToolMeta {
	const rawName = normalizeRawToolName(step.name, step.title, step.toolKind);
	if (/^(?:one[-_]ide\/)?(?:get_goal|list_goals)$/i.test(rawName)) {
		return { category: "goalQuery", verb: tr("查询目标"), rawName, loader: "reading" };
	}
	const nameLow = step.name.toLowerCase();
	const titleLow = step.title.toLowerCase();
	const kind = step.toolKind.toLowerCase();

	if (nameLow) {
		const builtin = classifyBuiltinText(nameLow, rawName);
		if (builtin) return builtin;
	}
	const byKind = classifyToolKind(kind, rawName);
	if (byKind) return byKind;
	if (nameLow) {
		const generic = classifyGenericText(nameLow, rawName);
		if (generic) return generic;
	}
	if (titleLow) {
		const builtin = classifyBuiltinText(titleLow, rawName);
		if (builtin) return builtin;
		const generic = classifyGenericText(titleLow, rawName);
		if (generic) return generic;
	}

	const fallbackVerb =
		step.title && !step.name && step.title.length <= 12
			? step.title
			: rawName
				? humanizeUnknownName(rawName)
				: tr("调用");
	return { category: "other", verb: fallbackVerb, rawName, loader: "working" };
}

export function groupSteps(steps: TraceStep[], onlyFailed: boolean): ProcessBlock[] {
	const blocks: ProcessBlock[] = [];
	let pendingTools: TraceStep[] = [];
	const flushTools = () => {
		if (!pendingTools.length) return;
		const groupId = "tools-" + pendingTools[0].id;
		const filtered = onlyFailed ? pendingTools.filter((s) => s.status === "failed") : pendingTools;
		if (filtered.length) {
			blocks.push({
				type: "tools",
				id: groupId,
				steps: filtered,
			});
		}
		pendingTools = [];
	};
	for (const step of steps) {
		if (step.kind === "tool") {
			pendingTools.push(step);
			continue;
		}
		flushTools();
		if (onlyFailed) continue;
		if (!step.output.trim() && step.status !== "in_progress") continue;
		blocks.push({
			type: step.kind,
			id: step.kind + "-" + step.id,
			step,
		});
	}
	flushTools();
	return blocks;
}

export function formatCallCount(count: number) {
	return count === 1 ? tr("1 次调用") : tr("%@ 次调用", count);
}

export function summarizeToolGroup(steps: TraceStep[]): string {
	// A failed or pending write is an attempt, not a recorded update.
	if (steps.some((step) => step.status !== "completed")) {
		return steps.length === 1 ? classifyTool(steps[0]).verb : formatCallCount(steps.length);
	}
	const counts: Record<ActionCategory, number> = {
		goalQuery: 0,
		run: 0,
		read: 0,
		edit: 0,
		delete: 0,
		search: 0,
		fetch: 0,
		record: 0,
		memory: 0,
		other: 0,
	};
	for (const s of steps) {
		const { category } = classifyTool(s);
		if (category === "delete") counts.edit++;
		else counts[category]++;
	}
	const parts: string[] = [];
	type Label = Parameters<typeof tr>[0];
	function add(count: number, single: Label, plural: Label) {
		if (count > 0) parts.push(count === 1 ? tr(single) : tr(plural, count));
	}
	add(counts.goalQuery, "已查询目标 1 次", "已查询目标 %@ 次");
	add(counts.run, "已运行 1 个命令", "已运行 %@ 个命令");
	add(counts.read, "已读取 1 个文件", "已读取 %@ 个文件");
	add(counts.edit, "已修改 1 个文件", "已修改 %@ 个文件");
	add(counts.search, "已搜索 1 次", "已搜索 %@ 次");
	add(counts.fetch, "已获取 1 个网页", "已获取 %@ 个网页");
	add(counts.memory, "已访问记忆 1 次", "已访问记忆 %@ 次");
	add(counts.record, "已记录 1 条进展", "已记录 %@ 条进展");
	add(counts.other, "已调用 1 个工具", "已调用 %@ 个工具");

	const sep = language === "en" ? ", " : "，";
	if (parts.length === 0) return tr("已调用 %@ 个工具", steps.length);
	if (parts.length <= 2) return parts.join(sep);
	return parts.slice(0, 2).join(sep) + sep + tr("共 %@ 次调用", steps.length);
}

function tryParseJSON(text: string): { ok: true; value: unknown } | { ok: false } {
	const trimmed = text.trim();
	if (!trimmed) return { ok: false };
	const first = trimmed[0];
	if (first !== "{" && first !== "[" && first !== '"') return { ok: false };
	try {
		return { ok: true, value: JSON.parse(trimmed) };
	} catch {
		return { ok: false };
	}
}

function unwrapNested(value: unknown, depth = 0): unknown {
	if (depth > 4 || value == null) return value;
	if (typeof value === "string") {
		const parsed = tryParseJSON(value);
		if (parsed.ok && typeof parsed.value === "object" && parsed.value !== null) {
			return unwrapNested(parsed.value, depth + 1);
		}
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => unwrapNested(item, depth + 1));
	}
	if (typeof value === "object") {
		const rec = value as Record<string, unknown>;
		// Unwrap standard MCP tool output envelope: { content: [{ type: "text", text: "..." }], isError? }
		if (Array.isArray(rec.content) && rec.content.length > 0) {
			const texts: string[] = [];
			let allText = true;
			for (const entry of rec.content) {
				if (
					entry &&
					typeof entry === "object" &&
					(entry as Record<string, unknown>).type === "text" &&
					typeof (entry as Record<string, unknown>).text === "string"
				) {
					texts.push((entry as Record<string, unknown>).text as string);
				} else {
					allText = false;
					break;
				}
			}
			if (allText && texts.length > 0) {
				const joined = texts.join("\n").trim();
				const inner = tryParseJSON(joined);
				const unwrapped = inner.ok ? unwrapNested(inner.value, depth + 1) : joined;
				const extras: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(rec)) {
					if (k !== "content" && k !== "isError") {
						extras[k] = unwrapNested(v, depth + 1);
					}
				}
				const hasExtras = Object.keys(extras).length > 0;
				if (rec.isError === true) {
					if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
						return { ...extras, ...(unwrapped as Record<string, unknown>), isError: true };
					}
					return { ...extras, error: unwrapped, isError: true };
				}
				if (hasExtras) {
					if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
						return { ...extras, ...(unwrapped as Record<string, unknown>) };
					}
					return { ...extras, output: unwrapped };
				}
				return unwrapped;
			}
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(rec)) {
			out[k] = unwrapNested(v, depth + 1);
		}
		return out;
	}
	return value;
}

export function parsePayload(raw: string): unknown {
	if (!raw || !raw.trim()) return undefined;
	const parsed = tryParseJSON(raw);
	if (!parsed.ok) return raw.trim();
	return unwrapNested(parsed.value);
}

const UUID_OR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_TOKEN_ID = /^[0-9a-zA-Z_-]{24,}$/;

function isIdKey(key: string): boolean {
	const lk = key.toLowerCase();
	return lk === "id" || lk.endsWith("_id") || /[a-z]Id$/.test(key);
}

export function isIdentifierString(key: string, value: string): boolean {
	if (UUID_OR_ID.test(value)) return true;
	if (isIdKey(key) && LONG_TOKEN_ID.test(value)) {
		return true;
	}
	return false;
}

export function shortId(value: string): string {
	if (value.length <= 16) return value;
	return value.slice(0, 8) + "…" + value.slice(-4);
}

function unwrapCommandArray(value: unknown): string | null {
	if (typeof value === "string") return value.trim();
	if (Array.isArray(value) && value.every((x) => typeof x === "string")) {
		const parts = value as string[];
		if (
			parts.length >= 3 &&
			/^(?:\/bin\/)?(?:bash|sh|zsh)$/.test(parts[0]) &&
			(parts[1] === "-lc" || parts[1] === "-c")
		) {
			return parts[2].trim();
		}
		return parts.join(" ").trim();
	}
	return null;
}

const INPUT_LABELS: Record<string, Parameters<typeof tr>[0]> = {
	cmd: "命令",
	command: "命令",
	commandline: "命令",
	script: "命令",
	path: "路径",
	file_path: "路径",
	filepath: "路径",
	targetfile: "路径",
	absolutepath: "路径",
	filename: "路径",
	file: "路径",
	workdir: "目录",
	cwd: "目录",
	directorypath: "目录",
	searchpath: "目录",
	query: "查询",
	pattern: "匹配",
	regex: "匹配",
	glob: "匹配",
	url: "地址",
	uri: "地址",
	text: "内容",
	body: "内容",
	content: "内容",
	kind: "类型",
	key: "键",
	project: "项目",
	prompt: "提示词",
	task: "任务",
};

const OUTPUT_LABELS: Record<string, Parameters<typeof tr>[0]> = {
	error: "错误",
	err: "错误",
	stderr: "错误输出",
	stdout: "输出",
	output: "输出",
	aggregated_output: "输出",
	formatted_output: "输出",
	text: "结果",
	result: "结果",
	reply: "回复",
	message: "消息",
	status: "状态",
	exit_code: "退出码",
	exitcode: "退出码",
	code: "退出码",
	count: "数量",
	items: "条目",
	matches: "匹配",
	results: "结果",
	path: "路径",
};

const SKIP_INPUT_KEYS = new Set([
	"yield_time_ms",
	"max_output_tokens",
	"tty",
	"login",
	"waitmsbeforeasync",
	"justification",
	"sandbox_permissions",
]);

function isCodeKey(key: string): boolean {
	const lk = key.toLowerCase();
	return (
		lk === "cmd" ||
		lk === "command" ||
		lk === "commandline" ||
		lk === "script" ||
		lk === "path" ||
		lk === "file_path" ||
		lk === "filepath" ||
		lk === "targetfile" ||
		lk === "absolutepath" ||
		lk === "filename" ||
		lk === "workdir" ||
		lk === "cwd" ||
		lk === "url" ||
		lk === "uri" ||
		lk === "key" ||
		lk === "pattern" ||
		lk === "regex" ||
		lk === "glob" ||
		lk === "stdout" ||
		lk === "stderr" ||
		lk === "output" ||
		lk === "aggregated_output" ||
		lk === "formatted_output" ||
		isIdKey(key)
	);
}

function labelFor(key: string, table: Record<string, Parameters<typeof tr>[0]>): string {
	const mapped = table[key.toLowerCase()];
	return mapped ? tr(mapped) : key;
}

function formatSimpleField(
	key: string,
	val: unknown,
	table: Record<string, Parameters<typeof tr>[0]>,
	category: ActionCategory,
	isOutput: boolean,
): PreviewField | null {
	if (val === null || val === undefined || val === "") return null;
	const lk = key.toLowerCase();
	if (lk === "cmd" || lk === "command" || lk === "commandline") {
		const cmd = unwrapCommandArray(val);
		if (!cmd) return null;
		return { key, label: labelFor(key, table), value: cmd, kind: "code" };
	}
	if (typeof val === "boolean") {
		return {
			key,
			label: labelFor(key, table),
			value: val ? tr("是") : tr("否"),
			kind: "muted",
		};
	}
	if (typeof val === "number") {
		return { key, label: labelFor(key, table), value: String(val), kind: "muted" };
	}
	if (typeof val === "string") {
		const trimmed = val.trim();
		if (!trimmed) return null;
		if (isIdentifierString(key, trimmed)) {
			return { key, label: labelFor(key, table), value: shortId(trimmed), kind: "code" };
		}
		const tailLines =
			isOutput &&
			(category === "run" ||
				lk === "stdout" ||
				lk === "stderr" ||
				lk === "output" ||
				lk === "aggregated_output" ||
				lk === "formatted_output")
				? 20
				: undefined;
		const headLines = isOutput && category === "read" && !tailLines ? 8 : undefined;
		return {
			key,
			label: labelFor(key, table),
			value: trimmed,
			kind: isCodeKey(key) || tailLines != null || headLines != null ? "code" : "text",
			tailLines,
			headLines,
		};
	}
	if (Array.isArray(val)) {
		if (val.length === 0) return null;
		if (val.every((x) => typeof x === "string") && val.length <= 5) {
			return {
				key,
				label: labelFor(key, table),
				value: (val as string[]).join("\n"),
				kind: isCodeKey(key) ? "code" : "text",
			};
		}
		return {
			key,
			label: labelFor(key, table),
			value: tr("%@ 项", val.length),
			kind: "muted",
		};
	}
	if (typeof val === "object") {
		const entries = Object.keys(val as Record<string, unknown>);
		if (entries.length === 0) return null;
		return {
			key,
			label: labelFor(key, table),
			value: tr("%@ 项", entries.length),
			kind: "muted",
		};
	}
	return null;
}

function firstSentence(text: string): string {
	const cleaned = text.trim();
	if (!cleaned) return "";
	const line =
		cleaned
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find(Boolean) ?? "";
	return line.length > 140 ? line.slice(0, 139) + "…" : line;
}

export function extractErrorReason(step: TraceStep): string | undefined {
	if (step.status !== "failed") return undefined;
	const out = parsePayload(step.output);
	if (typeof out === "string") return firstSentence(out) || undefined;
	if (out && typeof out === "object" && !Array.isArray(out)) {
		const rec = out as Record<string, unknown>;
		for (const k of ["error", "err", "message", "stderr", "output", "formatted_output", "text"]) {
			const v = rec[k];
			if (typeof v === "string" && v.trim()) {
				const reason = firstSentence(v);
				if (reason) return reason;
			}
		}
		const code = rec.exit_code ?? rec.exitCode ?? rec.code;
		if (typeof code === "number" && code !== 0) {
			return tr("退出码 %@", code);
		}
	}
	return undefined;
}

export function buildToolPreview(step: TraceStep, action: ActionCategory): ToolPreviewData {
	const category = action === "goalQuery" ? "read" : action;
	const parsedInput = parsePayload(step.input);
	const parsedOutput = parsePayload(step.output);

	const inputFields: PreviewField[] = [];
	if (parsedInput !== undefined) {
		if (typeof parsedInput === "object" && parsedInput !== null && !Array.isArray(parsedInput)) {
			for (const [k, v] of Object.entries(parsedInput as Record<string, unknown>)) {
				if (SKIP_INPUT_KEYS.has(k.toLowerCase())) continue;
				const field = formatSimpleField(k, v, INPUT_LABELS, category, false);
				if (field) inputFields.push(field);
			}
		} else {
			const field = formatSimpleField("input", parsedInput, INPUT_LABELS, category, false);
			if (field) inputFields.push({ ...field, label: tr("输入") });
		}
	}

	const diffs: DiffEntry[] = [];
	const outputFields: PreviewField[] = [];
	let consumedErrorKey: string | undefined;
	let consumedExitCode = false;

	if (parsedOutput !== undefined) {
		if (typeof parsedOutput === "object" && parsedOutput !== null && !Array.isArray(parsedOutput)) {
			const rec = parsedOutput as Record<string, unknown>;
			if (Array.isArray(rec._diffs)) {
				for (const d of rec._diffs) {
					if (
						d &&
						typeof d === "object" &&
						typeof (d as Record<string, unknown>).newText === "string"
					) {
						const item = d as Record<string, unknown>;
						diffs.push({
							path: typeof item.path === "string" ? item.path : "",
							oldText: typeof item.oldText === "string" ? item.oldText : undefined,
							newText: item.newText as string,
						});
					}
				}
			}
			const exitCode =
				typeof rec.exit_code === "number"
					? rec.exit_code
					: typeof rec.exitCode === "number"
						? rec.exitCode
						: undefined;
			if (
				step.status === "failed" ||
				rec.isError === true ||
				(exitCode != null && exitCode !== 0)
			) {
				let errText = "";
				if (typeof rec.error === "string" && rec.error.trim()) {
					errText = rec.error.trim();
					consumedErrorKey = "error";
				} else if (typeof rec.err === "string" && rec.err.trim()) {
					errText = rec.err.trim();
					consumedErrorKey = "err";
				} else if (typeof rec.message === "string" && rec.message.trim()) {
					errText = rec.message.trim();
					consumedErrorKey = "message";
				} else if (typeof rec.stderr === "string" && rec.stderr.trim()) {
					errText = firstSentence(rec.stderr);
					if (!rec.stderr.trim().includes("\n")) consumedErrorKey = "stderr";
				} else if (exitCode != null && exitCode !== 0) {
					errText = tr("退出码 %@", exitCode);
					consumedExitCode = true;
				}
				if (errText) {
					const withExit =
						exitCode != null && exitCode !== 0 && !errText.includes(String(exitCode));
					if (withExit) consumedExitCode = true;
					outputFields.push({
						key: "_error",
						label: tr("错误"),
						value: withExit ? `${errText}（${tr("退出码 %@", exitCode)}）` : errText,
						kind: "error",
					});
				}
			}
			for (const [k, v] of Object.entries(rec)) {
				const lk = k.toLowerCase();
				if (lk === "_diffs" || lk === "iserror" || lk === "_truncated") continue;
				if ((lk === "exit_code" || lk === "exitcode") && (v === 0 || consumedExitCode)) continue;
				if (consumedErrorKey && lk === consumedErrorKey) continue;
				const field = formatSimpleField(k, v, OUTPUT_LABELS, category, true);
				if (field) outputFields.push(field);
			}
		} else if (typeof parsedOutput === "string") {
			const trimmed = parsedOutput.trim();
			if (trimmed) {
				if (step.status === "failed") {
					outputFields.push({
						key: "_error",
						label: tr("错误"),
						value: firstSentence(trimmed),
						kind: "error",
					});
					if (trimmed.includes("\n")) {
						outputFields.push({
							key: "output",
							label: tr("输出"),
							value: trimmed,
							kind: "code",
							tailLines: 20,
						});
					}
				} else {
					outputFields.push({
						key: "output",
						label: tr("输出"),
						value: trimmed,
						kind: category === "run" || category === "read" ? "code" : "text",
						tailLines: category === "run" ? 20 : undefined,
						headLines: category === "read" ? 8 : undefined,
					});
				}
			}
		} else {
			const field = formatSimpleField("output", parsedOutput, OUTPUT_LABELS, category, true);
			if (field) outputFields.push({ ...field, label: tr("输出") });
		}
	}

	return {
		inputFields,
		outputFields,
		diffs,
		parsedInput,
		parsedOutput,
	};
}

export interface DiffRow {
	kind: "ctx" | "add" | "del";
	text: string;
}

export function computeDiffRows(oldText: string | undefined, newText: string): DiffRow[] {
	if (oldText != null && oldText === newText) return [];
	const after = newText === "" ? [] : newText.split(/\r?\n/);
	if (oldText == null || oldText === "") {
		return after.map((text) => ({ kind: "add", text }));
	}
	const before = oldText.split(/\r?\n/);
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (
		suffix < before.length - prefix &&
		suffix < after.length - prefix &&
		before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
	) {
		suffix++;
	}
	const rows: DiffRow[] = [];
	const ctxStart = Math.max(0, prefix - 2);
	for (let i = ctxStart; i < prefix; i++) {
		rows.push({ kind: "ctx", text: before[i] });
	}
	for (let i = prefix; i < before.length - suffix; i++) {
		rows.push({ kind: "del", text: before[i] });
	}
	for (let i = prefix; i < after.length - suffix; i++) {
		rows.push({ kind: "add", text: after[i] });
	}
	const ctxEnd = Math.min(after.length, after.length - suffix + 2);
	for (let i = after.length - suffix; i < ctxEnd; i++) {
		rows.push({ kind: "ctx", text: after[i] });
	}
	return rows;
}
