import { useEffect, useRef, useState, type DragEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { fetchBlob, type Attachment } from "../api";
import { phone, phonePreview, send } from "../phone/bridge";
import { tr } from "../i18n";
import { FileMark } from "../projects/FileMark";
import { Button, Icon, Loader, Problem, Sheet } from "../ui";

export const maxAttachments = 6;
const maxAttachmentBytes = 20 * 1024 * 1024;
const imageMimes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export type DraftAttachment = {
	id: string;
	file: File;
	name: string;
	mime: string;
	size: number;
	isImage: boolean;
	preview?: string;
};

type EncodedAttachment = {
	name: string;
	mime: string;
	data: string;
};

export function isImageMime(mime: string) {
	return imageMimes.has(mime);
}

function formatFileSize(bytes: number) {
	if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
	if (bytes >= 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
	return bytes + " B";
}

function splitFileName(name: string): [string, string] {
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || dot === name.length - 1) return [name, ""];
	return [name.slice(0, dot), name.slice(dot)];
}

export function validateAttachmentFile(file: File): DraftAttachment {
	if (file.size === 0) {
		throw Error(tr("文件为空，请重新选择"));
	}
	if (file.size > maxAttachmentBytes) {
		throw Error(tr("单个文件不能超过 20 MB"));
	}
	const isImage = isImageMime(file.type);
	return {
		id: crypto.randomUUID(),
		file,
		name: file.name || (isImage ? "image.png" : "file"),
		mime: file.type || "application/octet-stream",
		size: file.size,
		isImage,
		preview: isImage ? URL.createObjectURL(file) : undefined,
	};
}

export function revokeDraftPreviews(items: DraftAttachment[]) {
	for (const item of items) {
		if (item.preview) URL.revokeObjectURL(item.preview);
	}
}

function fileToBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(Error(tr("文件数据无效，请重新选择")));
		reader.onload = () => {
			const url = typeof reader.result === "string" ? reader.result : "";
			const comma = url.indexOf(",");
			if (!url || comma < 0) {
				reject(Error(tr("文件数据无效，请重新选择")));
				return;
			}
			resolve(url.slice(comma + 1));
		};
		reader.readAsDataURL(file);
	});
}

export async function encodeDraftAttachments(
	items: DraftAttachment[],
): Promise<EncodedAttachment[]> {
	return Promise.all(
		items.map(async ({ name, mime, file }) => ({
			name,
			mime,
			data: await fileToBase64(file),
		})),
	);
}

export function useDraftAttachments(existingCount = 0) {
	const [drafts, setDrafts] = useState<DraftAttachment[]>([]);
	const draftsRef = useRef(drafts);
	draftsRef.current = drafts;
	const [error, setError] = useState<unknown>();
	const [dragging, setDragging] = useState(false);

	useEffect(() => {
		return () => revokeDraftPreviews(draftsRef.current);
	}, []);

	function attach(list: Iterable<File>) {
		setError(undefined);
		const incoming = Array.from(list);
		if (!incoming.length) return;
		if (existingCount + draftsRef.current.length + incoming.length > maxAttachments) {
			setError(Error(tr("最多上传 6 个附件")));
			return;
		}
		const added: DraftAttachment[] = [];
		try {
			for (const file of incoming) added.push(validateAttachmentFile(file));
		} catch (e) {
			revokeDraftPreviews(added);
			setError(e);
			return;
		}
		setDrafts((prev) => [...prev, ...added]);
	}

	function remove(id: string) {
		setError(undefined);
		const removed = draftsRef.current.find((item) => item.id === id);
		if (removed) revokeDraftPreviews([removed]);
		setDrafts((prev) => prev.filter((item) => item.id !== id));
	}

	function clear() {
		setError(undefined);
		revokeDraftPreviews(draftsRef.current);
		setDrafts([]);
	}

	function onDragOver(e: DragEvent<HTMLElement>) {
		if (!Array.from(e.dataTransfer.types).includes("Files")) return;
		e.preventDefault();
		setDragging(true);
	}

	function onDragLeave(e: DragEvent<HTMLElement>) {
		if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
		setDragging(false);
	}

	function onDrop(e: DragEvent<HTMLElement>) {
		setDragging(false);
		const dropped = Array.from(e.dataTransfer.files);
		if (!dropped.length) return;
		e.preventDefault();
		attach(dropped);
	}

	return {
		drafts,
		draftsRef,
		error,
		setError,
		dragging,
		attach,
		remove,
		clear,
		dragHandlers: { onDragOver, onDragLeave, onDrop },
	};
}

function useAttachmentImage(id: string) {
	const query = useQuery({
		enabled: !phone,
		queryKey: ["attachment", id],
		queryFn: ({ signal }) => fetchBlob("/attachments?id=" + encodeURIComponent(id), signal),
		staleTime: Infinity,
		gcTime: 10 * 60 * 1000,
	});
	const [url, setUrl] = useState("");
	useEffect(() => {
		if (!query.data) {
			setUrl("");
			return;
		}
		const objectUrl = URL.createObjectURL(query.data);
		setUrl(objectUrl);
		return () => URL.revokeObjectURL(objectUrl);
	}, [query.data]);
	const src = phone ? phonePreview(id) : url;
	const [failed, setFailed] = useState<string>();
	return { src, isError: query.isError || failed === src, onError: () => setFailed(src) };
}

async function downloadAttachment(item: Pick<Attachment, "id" | "name">) {
	const name = item.name || item.id;
	if (phone) return send({ action: "download", attachment: item.id, name });
	const path =
		"/attachments?id=" +
		encodeURIComponent(item.id) +
		"&name=" +
		encodeURIComponent(name) +
		"&download=1";
	const blob = await fetchBlob(path);
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function FileAttachmentChip({
	label,
	size,
	onClick,
	onRemove,
	disabled,
}: {
	label: string;
	size: number;
	onClick?: () => void;
	onRemove?: () => void;
	disabled?: boolean;
}) {
	const [stem, ext] = splitFileName(label);
	const content = (
		<>
			<FileMark name={label} />
			<span className="attachmentName">{stem}</span>
			{ext && <span className="attachmentExt">{ext}</span>}
			<span className="attachmentMeta">{formatFileSize(size)}</span>
		</>
	);
	if (onClick) {
		return (
			<button
				type="button"
				role="listitem"
				className="attachmentChip"
				title={label}
				onClick={onClick}
			>
				{content}
			</button>
		);
	}
	return (
		<span role="listitem" className="attachmentChip" title={label}>
			{content}
			{onRemove && (
				<button
					type="button"
					className="attachmentRemove"
					aria-label={tr("移除 %@", label)}
					disabled={disabled}
					onClick={onRemove}
				>
					<Icon name="close" />
				</button>
			)}
		</span>
	);
}

function SavedImageThumb({
	item,
	onOpen,
	onRemove,
	disabled,
}: {
	item: Attachment;
	onOpen?: (id: string, name: string) => void;
	onRemove?: () => void;
	disabled?: boolean;
}) {
	const { src, isError, onError } = useAttachmentImage(item.id);
	const label = item.name || tr("图片");
	const image =
		src && !isError ? (
			<img src={src} alt={label} loading="lazy" onError={onError} />
		) : (
			<Icon name="image" />
		);
	if (onRemove) {
		return (
			<div className="draftThumb" title={label}>
				{image}
				<button
					type="button"
					className="removeThumb"
					aria-label={tr("移除 %@", label)}
					onClick={onRemove}
					disabled={disabled}
				>
					<Icon name="close" />
				</button>
			</div>
		);
	}
	return (
		<button
			type="button"
			className="commentThumb"
			aria-label={label}
			title={label}
			disabled={!src}
			onClick={() => src && onOpen?.(item.id, label)}
		>
			{image}
		</button>
	);
}

export function AttachmentPreview({ id, name }: { id: string; name: string }) {
	const { src, isError, onError } = useAttachmentImage(id);
	const save = useMutation({ mutationFn: () => downloadAttachment({ id, name }) });
	return (
		<>
			<div className="imagePreview">
				{isError ? (
					<Problem error={tr("预览加载失败")} />
				) : src ? (
					<img src={src} alt={name} onError={onError} />
				) : (
					<Loader />
				)}
			</div>
			{phone && (
				<footer>
					<Problem error={save.error} />
					<Button type="button" busy={save.isPending} onClick={() => save.mutate()}>
						{tr("保存原图")}
					</Button>
				</footer>
			)}
		</>
	);
}

export function AttachmentList({
	items,
	onOpenImage,
}: {
	items: Attachment[];
	onOpenImage?: (id: string, name: string) => void;
}) {
	const [preview, setPreview] = useState<{ id: string; name: string }>();
	const [downloadError, setDownloadError] = useState<unknown>();
	if (!items.length) return null;
	const openImage = onOpenImage ?? ((id: string, name: string) => setPreview({ id, name }));
	return (
		<>
			<div className="commentAttachments" role="list" aria-label={tr("附件")}>
				{items.map((att) => {
					if (isImageMime(att.mime)) {
						return (
							<div role="listitem" key={att.id}>
								<SavedImageThumb item={att} onOpen={openImage} />
							</div>
						);
					}
					const label = att.name || att.id;
					return (
						<FileAttachmentChip
							key={att.id}
							label={label}
							size={att.size}
							onClick={() => {
								setDownloadError(undefined);
								void downloadAttachment(att).catch(() =>
									setDownloadError(Error(tr("下载附件失败"))),
								);
							}}
						/>
					);
				})}
			</div>
			<Problem error={downloadError} />
			{!onOpenImage && preview && (
				<Sheet title={preview.name} size="lg" close={() => setPreview(undefined)}>
					<AttachmentPreview id={preview.id} name={preview.name} />
				</Sheet>
			)}
		</>
	);
}

export function DraftAttachmentList({
	existing = [],
	drafts,
	disabled,
	onRemoveExisting,
	onRemoveDraft,
}: {
	existing?: Attachment[];
	drafts: DraftAttachment[];
	disabled?: boolean;
	onRemoveExisting?: (id: string) => void;
	onRemoveDraft: (id: string) => void;
}) {
	if (!existing.length && !drafts.length) return null;
	return (
		<div className="draftAttachments" role="list" aria-label={tr("附件")}>
			{existing.map((att) => {
				if (isImageMime(att.mime)) {
					return (
						<div role="listitem" key={att.id}>
							<SavedImageThumb
								item={att}
								disabled={disabled}
								onRemove={onRemoveExisting ? () => onRemoveExisting(att.id) : undefined}
							/>
						</div>
					);
				}
				return (
					<FileAttachmentChip
						key={att.id}
						label={att.name || att.id}
						size={att.size}
						disabled={disabled}
						onRemove={onRemoveExisting ? () => onRemoveExisting(att.id) : undefined}
					/>
				);
			})}
			{drafts.map((item) => {
				if (item.isImage && item.preview) {
					return (
						<div key={item.id} role="listitem" className="draftThumb" title={item.name}>
							<img src={item.preview} alt={item.name} />
							<button
								type="button"
								className="removeThumb"
								aria-label={tr("移除 %@", item.name)}
								onClick={() => onRemoveDraft(item.id)}
								disabled={disabled}
							>
								<Icon name="close" />
							</button>
						</div>
					);
				}
				return (
					<FileAttachmentChip
						key={item.id}
						label={item.name}
						size={item.size}
						disabled={disabled}
						onRemove={() => onRemoveDraft(item.id)}
					/>
				);
			})}
		</div>
	);
}
