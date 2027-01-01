import { ApiError } from "../apiError";
import { tr } from "../i18n";
import { streamForm } from "../uploads";

type Bridge = {
	postMessage: (message: string) => void;
	onmessage: (event: MessageEvent<string>) => void;
};
const bridge = (window as Window & { OnePhone?: Bridge }).OnePhone;
export const phone = !!bridge;
type Message =
	| { action: "appInfo" | "restore" | "forget" }
	| { action: "scan"; prompt: string }
	| { action: "pair"; name: string; code: string }
	| { action: "request"; path: string; body?: string }
	| { action: "upload"; path: string; form: FormData }
	| { action: "download"; attachment?: string; fileQuery?: string; name: string };

const errors = {
	expired: "配对信息已失效，请使用电脑上的最新配对码或重新生成。",
	pairingInterrupted: "未收到配对结果。请检查网络，在电脑上生成新码后重试。",
	pairingStorage: "手机未能保存连接。请在电脑上核对新增设备后重新配对。",
	certificate: "无法验证电脑证书，请更新桌面端并重新扫码。",
	invalid: "请使用 One IDE 设置中生成的配对信息。",
	camera: "相机不可用，请粘贴电脑端的配对信息。",
	cameraPermission: "未获相机权限。请粘贴配对信息，或在系统设置中允许相机访问。",
	network: "电脑未响应，请确认手机连接已开启，且两端在同一局域网或 Tailscale 网络。",
	unreachable:
		"无法连接电脑。请核对电脑「设置 → 手机连接」中的地址和端口，并检查两端网络和电脑防火墙。",
	storage: "无法访问保存的连接，请重新配对。",
	download: "下载附件失败",
	upload: "无法读取附件文件",
} as const;
type Reply = { id: number; value: unknown; error?: keyof typeof errors; pull?: boolean };

function errorMessage(error: keyof typeof errors, value: unknown) {
	if (
		(error === "pairingInterrupted" || error === "pairingStorage") &&
		typeof value === "string" &&
		/^[A-Z2-7]{8}$/.test(value)
	) {
		return tr("手机未完成配对。若电脑上出现配对编号 %@，请先撤销该编号，再用新码重试。", value);
	}
	if (error === "unreachable" && typeof value === "string") {
		return value.startsWith("127.")
			? tr(
					"无法连接 %@。此地址指向手机本机。请在电脑「设置 → 手机连接」中改选与手机同网的地址，重新生成配对码。",
					value,
				)
			: tr(
					"无法连接 %@。请核对电脑「设置 → 手机连接」中的地址和端口，检查两端网络和电脑防火墙。",
					value,
				);
	}
	return tr(errors[error] ?? errors.network);
}

const pending = new Map<number, (reply: Reply) => void>();
let serial = 0;
if (bridge) {
	// Give the focused control and its enclosing layers the same chance to handle
	// Back as Escape. Android backgrounds the task only if nothing handled it.
	window.addEventListener("phoneback", (back) => {
		const escape = new KeyboardEvent("keydown", {
			key: "Escape",
			code: "Escape",
			bubbles: true,
			cancelable: true,
		});
		if (!(document.activeElement ?? document).dispatchEvent(escape)) back.preventDefault();
	});
	bridge.onmessage = (event) => {
		const reply: Reply = JSON.parse(event.data);
		pending.get(reply.id)?.(reply);
	};
}

export function send<T>(message: Message, signal?: AbortSignal) {
	return new Promise<T>((resolve, reject) => {
		if (!bridge) throw Error(tr("操作失败"));
		signal?.throwIfAborted();
		const id = ++serial;
		const upload = message.action === "upload" ? streamForm(message.form) : undefined;
		const chunk = (data: string | null) =>
			bridge.postMessage(JSON.stringify({ action: "chunk", id, data }));
		const abort = () => {
			pending.delete(id);
			reject(signal?.reason);
			if (upload) {
				void upload.chunks.return();
				chunk(null);
			}
		};
		signal?.addEventListener("abort", abort, { once: true });
		pending.set(id, ({ value, error, pull }) => {
			if (pull && upload) {
				// An empty chunk is EOF. A failed read must abort the HTTP write.
				void upload.chunks.next().then(
					(part) => {
						if (pending.has(id)) chunk(part.done ? "" : part.value);
					},
					() => chunk(null),
				);
				return;
			}
			signal?.removeEventListener("abort", abort);
			pending.delete(id);
			void upload?.chunks.return();
			if (error) reject(Error(errorMessage(error, value)));
			else resolve(value as T);
		});
		try {
			const packet =
				message.action === "upload"
					? { id, action: message.action, path: message.path, type: upload?.type }
					: { id, ...message };
			bridge.postMessage(JSON.stringify(packet));
		} catch (err) {
			signal?.removeEventListener("abort", abort);
			pending.delete(id);
			void upload?.chunks.return();
			reject(err);
		}
	});
}

// The Android WebView serves these directly from the pinned connection.
export const phonePreview = (id: string) => "/preview/" + encodeURIComponent(id);
export const phoneProjectFile = (project: string, path: string) =>
	"/project-file?project=" + encodeURIComponent(project) + "&path=" + encodeURIComponent(path);

export async function phoneRequest(path: string, body?: unknown, signal?: AbortSignal) {
	const result = await send<{ status: number; data: string }>(
		body instanceof FormData
			? { action: "upload", path, form: body }
			: { action: "request", path, body: JSON.stringify(body) },
		signal,
	);
	// The native connection also signals revocation for file and attachment streams.
	if (result.status === 401)
		throw new ApiError(result.status, tr("访问已撤销，请移除此电脑并重新配对。"));
	if (result.status === 403)
		throw new ApiError(
			result.status,
			tr("请在电脑的「设置 → 手机连接」中检查授权并确认已更新桌面端。"),
		);
	if (result.status === 503)
		throw new ApiError(result.status, tr("电脑暂时无法核对设备授权，请稍后重试。"));
	return new Response(result.data, {
		status: result.status,
		headers: { "Content-Type": "application/json" },
	});
}
