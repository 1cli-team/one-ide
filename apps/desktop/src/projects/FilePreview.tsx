import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
	api,
	fetchProjectFileBlob,
	projectFileMediaUrl,
	type GoalArtifact,
	type Project,
	type ProjectFileMeta,
} from "../api";
import { ApiError } from "../apiError";
import { tr } from "../i18n";
import { phone, send } from "../phone/bridge";
import { PhoneAccessIssue } from "../phone/Session";
import { Action, Button, Icon, isIMEEvent, Loader, Problem, Text, Tip, date } from "../ui";
import { FileMark } from "./FileMark";

export interface PreviewTarget {
	path: string;
	title?: string;
	artifact?: GoalArtifact;
}

const MAX_TEXT_BYTES = 1_500_000;
const MAX_IMAGE_BLOB_BYTES = 30 * 1024 * 1024;
const MAX_PDF_BLOB_BYTES = 30 * 1024 * 1024;
const MAX_CSV_ROWS = 500;
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

function formatBytes(bytes: number) {
	if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
	if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
	if (bytes >= 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
	return bytes + " B";
}

function formatMediaClock(seconds: number) {
	if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function parseDelimited(input: string, delimiter: string): { rows: string[][]; totalRows: number } {
	const rows: string[][] = [];
	let totalRows = 0;
	let row: string[] = [];
	let cell = "";
	let inQuotes = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (inQuotes) {
			if (ch === '"') {
				if (input[i + 1] === '"') {
					cell += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				cell += ch;
			}
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
		} else if (ch === delimiter) {
			row.push(cell);
			cell = "";
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && input[i + 1] === "\n") i++;
			row.push(cell);
			cell = "";
			if (row.length > 1 || row[0] !== "") {
				totalRows++;
				if (rows.length <= MAX_CSV_ROWS) rows.push(row);
			}
			row = [];
		} else {
			cell += ch;
		}
	}
	if (cell !== "" || row.length > 0) {
		row.push(cell);
		if (row.length > 1 || row[0] !== "") {
			totalRows++;
			if (rows.length <= MAX_CSV_ROWS) rows.push(row);
		}
	}
	return { rows, totalRows };
}

function fullLocalPath(project: Project, relative: string) {
	const windows = /^(?:[a-z]:\\|\\\\)/i.test(project.path);
	const sep = windows ? "\\" : "/";
	const local = windows ? relative.replaceAll("/", sep) : relative;
	return !local || project.path.endsWith(sep) ? project.path + local : project.path + sep + local;
}

function AudioPlayer({
	src,
	name,
	size,
	onDownload,
}: {
	src: string;
	name: string;
	size: number;
	onDownload: () => void;
}) {
	const ref = useRef<HTMLAudioElement>(null);
	const [playing, setPlaying] = useState(false);
	const [current, setCurrent] = useState(0);
	const [duration, setDuration] = useState(0);
	const [rateIndex, setRateIndex] = useState(1);
	const [muted, setMuted] = useState(false);
	const [volume, setVolume] = useState(1);
	const [mediaError, setMediaError] = useState(false);

	useEffect(() => {
		setPlaying(false);
		setCurrent(0);
		setDuration(0);
		setMediaError(false);
	}, [src]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (isIMEEvent(e) || e.defaultPrevented) return;
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON") return;
			const el = ref.current;
			if (!el) return;
			if (e.code === "Space") {
				e.preventDefault();
				if (el.paused) void el.play().catch(() => {});
				else el.pause();
			} else if (e.key === "ArrowLeft") {
				e.preventDefault();
				el.currentTime = Math.max(0, el.currentTime - 5);
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				el.currentTime = Math.min(el.duration || el.currentTime + 5, el.currentTime + 5);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	function togglePlay() {
		const el = ref.current;
		if (!el) return;
		if (el.paused) void el.play().catch(() => setMediaError(true));
		else el.pause();
	}

	function seekBy(delta: number) {
		const el = ref.current;
		if (!el) return;
		const limit = Number.isFinite(el.duration) ? el.duration : current + Math.max(0, delta);
		const next = Math.max(0, Math.min(limit, el.currentTime + delta));
		el.currentTime = next;
		setCurrent(next);
	}

	function cycleRate() {
		const next = (rateIndex + 1) % PLAYBACK_RATES.length;
		setRateIndex(next);
		if (ref.current) ref.current.playbackRate = PLAYBACK_RATES[next];
	}

	function toggleMute() {
		const next = !muted;
		setMuted(next);
		if (ref.current) ref.current.muted = next;
	}

	const pct = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;

	return (
		<div className="audioStage">
			<div className="audioCard">
				<audio
					ref={ref}
					src={src}
					preload="metadata"
					onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
					onDurationChange={(e) => setDuration(e.currentTarget.duration || 0)}
					onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
					onPlay={() => setPlaying(true)}
					onPause={() => setPlaying(false)}
					onEnded={() => setPlaying(false)}
					onError={() => setMediaError(true)}
				/>
				<div className="audioTop">
					<span className="audioMark">
						<FileMark name={name} />
					</span>
					<div className="audioInfo">
						<strong className="clip" title={name}>
							{name}
						</strong>
						<span>
							{formatBytes(size)}
							{duration > 0 ? `  ${formatMediaClock(duration)}` : ""}
						</span>
					</div>
				</div>

				{mediaError ? (
					<div className="audioError">
						<Problem error={tr("当前环境无法播放此音频格式")} />
						<Button type="button" className="secondary" onClick={onDownload}>
							<Icon name="download" />
							{tr("下载文件")}
						</Button>
					</div>
				) : (
					<>
						<div className="audioProgress">
							<input
								type="range"
								className="mediaRange"
								aria-label={tr("播放进度")}
								min={0}
								max={duration || 100}
								step={0.1}
								value={duration > 0 ? current : 0}
								disabled={!duration}
								style={{ ["--range-pct" as string]: `${pct}%` }}
								onChange={(e) => {
									const next = Number(e.target.value);
									setCurrent(next);
									if (ref.current) ref.current.currentTime = next;
								}}
							/>
							<div className="audioTimes">
								<span>{formatMediaClock(current)}</span>
								<span>{duration > 0 ? formatMediaClock(duration) : "--:--"}</span>
							</div>
						</div>

						<div className="audioControls">
							<button
								type="button"
								className="audioRate"
								aria-label={tr("倍速")}
								onClick={cycleRate}
							>
								{PLAYBACK_RATES[rateIndex]}×
							</button>
							<div className="audioTransport">
								<button
									type="button"
									className="audioSkip"
									aria-label={tr("快退 10 秒")}
									onClick={() => seekBy(-10)}
								>
									-10s
								</button>
								<button
									type="button"
									className="audioPlayBtn"
									aria-label={playing ? tr("暂停") : tr("播放")}
									onClick={togglePlay}
								>
									<Icon name={playing ? "pause" : "play"} />
								</button>
								<button
									type="button"
									className="audioSkip"
									aria-label={tr("快进 10 秒")}
									onClick={() => seekBy(10)}
								>
									+10s
								</button>
							</div>
							<div className="audioVolume">
								<Action
									name={muted || volume === 0 ? "mute" : "volume"}
									label={muted ? tr("取消静音") : tr("静音")}
									run={toggleMute}
								/>
								<input
									type="range"
									className="mediaRange audioVolumeRange"
									aria-label={tr("音量")}
									min={0}
									max={1}
									step={0.05}
									value={muted ? 0 : volume}
									style={{ ["--range-pct" as string]: `${(muted ? 0 : volume) * 100}%` }}
									onChange={(e) => {
										const v = Number(e.target.value);
										setVolume(v);
										setMuted(v === 0);
										if (ref.current) {
											ref.current.volume = v;
											ref.current.muted = v === 0;
										}
									}}
								/>
							</div>
						</div>
					</>
				)}
			</div>
		</div>
	);
}

function CodeLines({ text }: { text: string }) {
	const lines = useMemo(() => text.split(/\r?\n/), [text]);
	return (
		<div className="previewCodeWrap">
			<table className="previewCodeTable" role="presentation">
				<tbody>
					{lines.map((line, i) => (
						<tr key={i}>
							<td className="previewLineNo" aria-hidden="true">
								{i + 1}
							</td>
							<td className="previewLineText">{line || "\n"}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export function FilePreview({
	project,
	target,
	onClose,
	onNavigate,
	hasPrev,
	hasNext,
	onJumpTurn,
}: {
	project: Project;
	target: PreviewTarget;
	onClose: (missing: boolean) => void;
	onNavigate?: (dir: -1 | 1) => void;
	hasPrev?: boolean;
	hasNext?: boolean;
	onJumpTurn?: (turn: number) => void;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => setOpen(true), []);
	const accessIssue = useContext(PhoneAccessIssue);

	const fileName = useMemo(() => {
		const parts = target.path.split("/");
		return parts[parts.length - 1] || target.path;
	}, [target.path]);

	const metaQuery = useQuery({
		enabled: !accessIssue,
		queryKey: ["project-file-meta", project.id, target.path],
		queryFn: ({ signal }) =>
			api<ProjectFileMeta>(
				"/projects/file?meta=1&project=" +
					encodeURIComponent(project.id) +
					"&path=" +
					encodeURIComponent(target.path),
				undefined,
				signal,
			),
	});

	// A phone must recheck the file after the workspace reconnects as well
	// as on first open. Ordinary workspace polls leave the preview alone.
	const checkingFile = phone
		? !metaQuery.isFetchedAfterMount || metaQuery.isFetching
		: metaQuery.isError && metaQuery.isFetching;
	const missing = metaQuery.error instanceof ApiError && metaQuery.error.status === 404;
	const meta = accessIssue || checkingFile || metaQuery.isError ? undefined : metaQuery.data;
	const kind = meta?.kind ?? target.artifact?.kind ?? "file";
	const isMedia = kind === "audio" || kind === "video";
	const isImage = kind === "image";
	const isPdf = kind === "pdf";
	const isTextLike =
		!!meta &&
		!isMedia &&
		!isImage &&
		!isPdf &&
		(meta.text ||
			kind === "md" ||
			kind === "csv" ||
			kind === "html" ||
			kind === "json" ||
			kind === "code" ||
			kind === "txt");
	const tooLargeForText = isTextLike && (meta?.size ?? 0) > MAX_TEXT_BYTES;
	const tooLargeForImage = isImage && (meta?.size ?? 0) > MAX_IMAGE_BLOB_BYTES;
	const canEmbedPdf = isPdf && !phone && (meta?.size ?? 0) <= MAX_PDF_BLOB_BYTES;

	const mediaUrlQuery = useQuery({
		enabled: !!meta && isMedia,
		queryKey: ["project-file-media", project.id, target.path, meta?.modTime],
		queryFn: ({ signal }) => projectFileMediaUrl(project.id, target.path, signal),
		staleTime: 5 * 60 * 1000,
	});

	const contentQuery = useQuery({
		enabled:
			!!meta && ((isTextLike && !tooLargeForText) || (isImage && !tooLargeForImage) || canEmbedPdf),
		// Returning from DocumentsUI can recheck the same file before the
		// previous body leaves the cache. Bind each phone read to that check.
		queryKey: [
			"project-file-body",
			project.id,
			target.path,
			phone && meta ? metaQuery.dataUpdatedAt : meta?.modTime,
		],
		queryFn: async ({ signal }) => {
			const blob = await fetchProjectFileBlob(project.id, target.path, signal);
			if (isTextLike) return { kind: "text" as const, text: await blob.text() };
			return { kind: "blob" as const, blob };
		},
		staleTime: 30_000,
		gcTime: phone ? 0 : undefined,
	});

	const [blobUrl, setBlobUrl] = useState("");
	useEffect(() => {
		if (contentQuery.data?.kind !== "blob") {
			setBlobUrl("");
			return;
		}
		const url = URL.createObjectURL(contentQuery.data.blob);
		setBlobUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [contentQuery.data]);

	const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
	const [imageActual, setImageActual] = useState(false);
	const [jsonFormatted, setJsonFormatted] = useState(false);
	const [copied, setCopied] = useState(false);
	const [actionError, setActionError] = useState<unknown>();
	const [videoError, setVideoError] = useState(false);

	useEffect(() => {
		setViewMode(kind === "html" ? "source" : "rendered");
		setImageActual(false);
		setJsonFormatted(false);
		setCopied(false);
		setActionError(undefined);
		setVideoError(false);
	}, [target.path, kind]);

	const rawText =
		contentQuery.isSuccess && contentQuery.data.kind === "text" ? contentQuery.data.text : "";
	const prettyJson = useMemo(() => {
		if (kind !== "json" || !rawText) return null;
		try {
			const formatted = JSON.stringify(JSON.parse(rawText), null, 2);
			return formatted !== rawText ? formatted : null;
		} catch {
			return null;
		}
	}, [kind, rawText]);

	const csvData = useMemo(() => {
		if (kind !== "csv" || !rawText) return null;
		const delimiter = fileName.toLowerCase().endsWith(".tsv") ? "\t" : ",";
		return parseDelimited(rawText, delimiter);
	}, [kind, rawText, fileName]);

	const displayText = jsonFormatted && prettyJson ? prettyJson : rawText;
	const canCopy = isTextLike && !!displayText;
	const copyLabel = copied ? tr("已复制") : tr("复制内容");

	async function copyText() {
		if (!displayText) return;
		try {
			await navigator.clipboard.writeText(displayText);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch {
			setActionError(tr("无法复制内容"));
		}
	}

	// The Android picker backgrounds the app. Keep its result across the
	// ensuing metadata refresh, but never show it on a different preview.
	const download = useMutation({
		gcTime: 0,
		mutationFn: async ({ path }: PreviewTarget) => {
			if (phone) {
				const query =
					"project=" +
					encodeURIComponent(project.id) +
					"&path=" +
					encodeURIComponent(path) +
					"&download=1";
				return send<boolean>({ action: "download", fileQuery: query, name: fileName });
			}
			const blob = await fetchProjectFileBlob(project.id, path);
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = fileName;
			document.body.appendChild(link);
			link.click();
			link.remove();
			window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
		},
	});
	const currentDownload = download.variables === target;
	const downloadFailed = currentDownload && download.isError;
	const missingDownload = phone && missing && downloadFailed;
	const failureMessage = phone ? tr("保存未完成，需要手动重新下载。") : tr("下载文件失败");
	const downloadError =
		downloadFailed && !checkingFile && !missingDownload ? failureMessage : undefined;

	function retryPreview() {
		// Re-reading the source must never write to a previous picker destination.
		if (missingDownload) download.reset();
		void metaQuery.refetch();
	}

	function downloadFile() {
		if (!meta || download.isPending) return;
		setActionError(undefined);
		download.mutate(target);
	}

	function revealInFinder() {
		setActionError(undefined);
		void invoke("reveal_path", {
			path: fullLocalPath(project, target.path),
			folder: false,
		}).catch(setActionError);
	}

	const heading = target.title || target.artifact?.title || fileName;
	const showSubtitle = heading !== target.path;

	function renderModeSwitch() {
		if (!meta || contentQuery.isPending || contentQuery.isError) return null;
		if (kind === "md" || kind === "html") {
			return (
				<div className="previewSegment" role="group" aria-label={tr("预览方式")}>
					<button
						type="button"
						aria-pressed={viewMode === "rendered"}
						onClick={() => setViewMode("rendered")}
					>
						{tr("预览")}
					</button>
					<button
						type="button"
						aria-pressed={viewMode === "source"}
						onClick={() => setViewMode("source")}
					>
						{tr("源码")}
					</button>
				</div>
			);
		}
		if (kind === "csv" && csvData && csvData.rows.length > 0) {
			return (
				<div className="previewSegment" role="group" aria-label={tr("预览方式")}>
					<button
						type="button"
						aria-pressed={viewMode === "rendered"}
						onClick={() => setViewMode("rendered")}
					>
						{tr("表格")}
					</button>
					<button
						type="button"
						aria-pressed={viewMode === "source"}
						onClick={() => setViewMode("source")}
					>
						{tr("源码")}
					</button>
				</div>
			);
		}
		if (kind === "json" && prettyJson) {
			return (
				<div className="previewSegment" role="group" aria-label={tr("格式")}>
					<button
						type="button"
						aria-pressed={!jsonFormatted}
						onClick={() => setJsonFormatted(false)}
					>
						{tr("原文")}
					</button>
					<button type="button" aria-pressed={jsonFormatted} onClick={() => setJsonFormatted(true)}>
						{tr("格式化")}
					</button>
				</div>
			);
		}
		if (isImage && blobUrl) {
			return (
				<div className="previewSegment" role="group" aria-label={tr("缩放")}>
					<button type="button" aria-pressed={!imageActual} onClick={() => setImageActual(false)}>
						{tr("适应")}
					</button>
					<button type="button" aria-pressed={imageActual} onClick={() => setImageActual(true)}>
						1:1
					</button>
				</div>
			);
		}
		return null;
	}

	function renderBody() {
		if (metaQuery.isPending || checkingFile) {
			return (
				<div className="previewEmpty">
					<Loader />
				</div>
			);
		}
		if (metaQuery.isError) {
			return (
				<div className="previewEmpty">
					<Problem error={metaQuery.error} />
					{missing && (
						<p className="muted">
							{missingDownload
								? tr("文件未保存。请将文件放回原位置，重试预览后重新下载。")
								: tr("将文件放回原位置后重试，或关闭预览查看最新目录。")}
						</p>
					)}
					<Button type="button" className="secondary" onClick={retryPreview}>
						{missingDownload ? tr("重试预览") : tr("重试")}
					</Button>
				</div>
			);
		}
		if (!meta) return null;

		if (isMedia) {
			if (mediaUrlQuery.isPending) {
				return (
					<div className="previewEmpty">
						<Loader />
					</div>
				);
			}
			if (mediaUrlQuery.isError || !mediaUrlQuery.data) {
				return (
					<div className="previewEmpty">
						<Problem error={mediaUrlQuery.error ?? tr("媒体加载失败")} />
						<Button
							type="button"
							className="secondary"
							onClick={() => void mediaUrlQuery.refetch()}
						>
							{tr("重试")}
						</Button>
					</div>
				);
			}
			if (kind === "audio") {
				return (
					<AudioPlayer
						src={mediaUrlQuery.data}
						name={fileName}
						size={meta.size}
						onDownload={downloadFile}
					/>
				);
			}
			return (
				<div className="videoStage">
					{videoError ? (
						<div className="previewEmpty">
							<Problem error={tr("当前环境无法播放此视频格式")} />
							<div className="actions">
								{isTauri() && (
									<Button type="button" className="primary" onClick={revealInFinder}>
										<Icon name="external" />
										{"macos" in document.documentElement.dataset
											? tr("在访达中打开")
											: tr("在文件管理器中打开")}
									</Button>
								)}
								<Button
									type="button"
									className="secondary"
									onClick={downloadFile}
									busy={download.isPending}
								>
									<Icon name="download" />
									{tr("下载文件")}
								</Button>
							</div>
						</div>
					) : (
						<video
							key={mediaUrlQuery.data}
							className="previewVideo"
							src={mediaUrlQuery.data}
							controls
							playsInline
							preload="metadata"
							onError={() => setVideoError(true)}
						/>
					)}
				</div>
			);
		}

		if (tooLargeForText || tooLargeForImage || (!isTextLike && !isImage && !canEmbedPdf)) {
			return (
				<div className="previewEmpty previewBinary">
					<span className="previewBinaryMark">
						<FileMark name={fileName} />
					</span>
					<strong>{fileName}</strong>
					<p className="muted">
						{tooLargeForText || tooLargeForImage
							? tr("文件较大（%@），请下载或在本地打开查看", formatBytes(meta.size))
							: tr("暂不支持直接预览此格式（%@）", formatBytes(meta.size))}
					</p>
					<div className="actions">
						{isTauri() ? (
							<>
								<Button type="button" className="primary" onClick={revealInFinder}>
									<Icon name="external" />
									{"macos" in document.documentElement.dataset
										? tr("在访达中打开")
										: tr("在文件管理器中打开")}
								</Button>
								<Button
									type="button"
									className="secondary"
									onClick={downloadFile}
									busy={download.isPending}
								>
									<Icon name="download" />
									{tr("下载文件")}
								</Button>
							</>
						) : (
							<Button
								type="button"
								className="primary"
								onClick={downloadFile}
								busy={download.isPending}
							>
								<Icon name="download" />
								{tr("下载文件")}
							</Button>
						)}
					</div>
				</div>
			);
		}

		if (contentQuery.isPending) {
			return (
				<div className="previewEmpty">
					<Loader />
				</div>
			);
		}
		if (contentQuery.isError) {
			return (
				<div className="previewEmpty">
					<Problem error={contentQuery.error} />
					<Button type="button" className="secondary" onClick={() => void contentQuery.refetch()}>
						{tr("重试")}
					</Button>
				</div>
			);
		}

		if (isImage && blobUrl) {
			return (
				<div className={imageActual ? "previewImageStage actual" : "previewImageStage"}>
					<img src={blobUrl} alt={fileName} />
				</div>
			);
		}

		if (canEmbedPdf && blobUrl) {
			return <iframe src={blobUrl} title={fileName} className="previewFrame previewPdf" />;
		}

		if (kind === "md" && viewMode === "rendered") {
			return (
				<div className="previewProse scroll">
					<Text body={rawText} />
				</div>
			);
		}

		if (kind === "html" && viewMode === "rendered") {
			return <iframe sandbox="" srcDoc={rawText} title={fileName} className="previewFrame" />;
		}

		if (kind === "csv" && viewMode === "rendered" && csvData && csvData.rows.length > 0) {
			const [head, ...body] = csvData.rows;
			return (
				<div className="previewTableWrap scroll">
					<table className="previewCsvTable">
						<thead>
							<tr>
								{head.map((cell, idx) => (
									<th key={idx}>{cell}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{body.map((row, rIdx) => (
								<tr key={rIdx}>
									{head.map((_, cIdx) => (
										<td key={cIdx}>{row[cIdx] ?? ""}</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
					{csvData.totalRows > MAX_CSV_ROWS + 1 && (
						<p className="previewTruncateNote">
							{tr("仅展示前 %@ 行，共 %@ 行", MAX_CSV_ROWS, csvData.totalRows - 1)}
						</p>
					)}
				</div>
			);
		}

		return (
			<div className="previewCodeScroll scroll">
				<CodeLines text={displayText} />
			</div>
		);
	}

	function renderPreview() {
		if (accessIssue) {
			return (
				<>
					<header className="previewHead">
						<Dialog.Title className="previewIdentity">{tr("预览")}</Dialog.Title>
						<Dialog.Close aria-label={tr("关闭")} className="icon">
							<Icon name="close" />
						</Dialog.Close>
					</header>
					<p className="previewEmpty" role="status">
						<span>{accessIssue}</span>
						{downloadFailed && <span>{failureMessage}</span>}
					</p>
				</>
			);
		}
		return (
			<>
				<header className="previewHead">
					<div className="previewIdentity">
						<FileMark name={fileName} />
						<div className="previewTitleWrap">
							<Dialog.Title className="clip" title={heading}>
								{heading}
							</Dialog.Title>
							{showSubtitle && (
								<span className="previewPath clip" title={target.path}>
									{target.path}
								</span>
							)}
						</div>
					</div>
					<div className="previewControls">
						{onNavigate && (hasPrev || hasNext) && (
							<div className="previewNav">
								<Action
									name="chevron-left"
									label={tr("上一个产物")}
									disabled={!hasPrev}
									run={() => onNavigate(-1)}
								/>
								<Action
									name="chevron-right"
									label={tr("下一个产物")}
									disabled={!hasNext}
									run={() => onNavigate(1)}
								/>
							</div>
						)}
						{renderModeSwitch()}
						{!phone && canCopy && (
							<Action
								name={copied ? "check" : "copy"}
								label={copyLabel}
								run={() => void copyText()}
							/>
						)}
						{isTauri() && (
							<Action
								name="external"
								label={
									"macos" in document.documentElement.dataset
										? tr("在访达中打开")
										: tr("在文件管理器中打开")
								}
								run={revealInFinder}
							/>
						)}
						<Action
							name="download"
							label={tr("下载文件")}
							disabled={!meta}
							busy={download.isPending}
							run={downloadFile}
						/>
						<Tip label={tr("关闭")}>
							<Dialog.Close aria-label={tr("关闭")} className="icon">
								<Icon name="close" />
							</Dialog.Close>
						</Tip>
					</div>
				</header>

				{(target.artifact?.summary || target.artifact?.turn || meta) && (
					<div className="previewSubbar">
						{target.artifact?.summary ? (
							<span className="previewArtifactSummary clip" title={target.artifact.summary}>
								{target.artifact.summary}
							</span>
						) : (
							<span className="previewArtifactSummary muted clip" title={target.path}>
								{target.path}
							</span>
						)}
						<div className="previewSubbarMeta">
							{phone && canCopy && (
								<button type="button" className="secondary" onClick={() => void copyText()}>
									{copyLabel}
								</button>
							)}
							{currentDownload && download.data === true && (
								<span role="status">{tr("文件已保存")}</span>
							)}
							{meta && <span>{formatBytes(meta.size)}</span>}
							{target.artifact?.updatedAt ? <span>{date(target.artifact.updatedAt)}</span> : null}
							{target.artifact?.turn ? (
								onJumpTurn ? (
									<button
										type="button"
										className="okrSource"
										onClick={() => {
											const turn = target.artifact!.turn;
											onClose(missing);
											onJumpTurn(turn);
										}}
									>
										#{target.artifact.turn}
									</button>
								) : (
									<span>#{target.artifact.turn}</span>
								)
							) : null}
						</div>
					</div>
				)}

				<Problem error={actionError ?? downloadError} />
				<div className="previewBody">{renderBody()}</div>
			</>
		);
	}

	return (
		<Dialog.Root
			open={open}
			onOpenChange={setOpen}
			onOpenChangeComplete={(visible) => {
				if (!visible) onClose(missing);
			}}
		>
			<Dialog.Portal>
				<Dialog.Backdrop className="shade" />
				<Dialog.Popup
					className="sheet filePreviewModal"
					aria-label={accessIssue ? tr("预览") : heading}
				>
					{renderPreview()}
				</Dialog.Popup>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
