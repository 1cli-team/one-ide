import { tr } from "../i18n";

type Bridge = {
	postMessage: (message: string) => void;
	onmessage: (event: MessageEvent<string>) => void;
};
const bridge = (window as Window & { OnePhone?: Bridge }).OnePhone;
export const phone = !!bridge;
type Message =
	| { action: "restore" | "forget" }
	| { action: "scan"; prompt: string }
	| { action: "pair"; name: string; code: string }
	| { action: "request"; path: string; body?: string }
	| { action: "download"; attachment: string; name: string };

const errors = {
	expired: "配对信息已失效，请在电脑上重新生成。",
	certificate: "无法验证电脑证书，请更新桌面端并重新扫码。",
	invalid: "请使用 One IDE 设置中生成的配对信息。",
	camera: "相机不可用，请粘贴电脑端的配对信息。",
	network: "电脑未响应，请确认手机连接已开启，且两端在同一局域网或 Tailscale 网络。",
	storage: "无法访问保存的连接，请重新配对。",
	download: "下载附件失败",
} as const;
type Reply = { id: number; value: unknown; error?: keyof typeof errors };
const pending = new Map<number, (reply: Reply) => void>();
let serial = 0;
if (bridge) {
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
		const abort = () => {
			pending.delete(id);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		pending.set(id, ({ value, error }) => {
			signal?.removeEventListener("abort", abort);
			pending.delete(id);
			if (error) reject(Error(tr(errors[error] ?? errors.network)));
			else resolve(value as T);
		});
		try {
			bridge.postMessage(JSON.stringify({ id, ...message }));
		} catch (err) {
			signal?.removeEventListener("abort", abort);
			pending.delete(id);
			reject(err);
		}
	});
}

// The Android WebView serves these images directly from the pinned connection.
export const phonePreview = (id: string) => "/preview/" + encodeURIComponent(id);

export async function phoneRequest(path: string, body?: unknown, signal?: AbortSignal) {
	const result = await send<{ status: number; data: string }>(
		{ action: "request", path, body: JSON.stringify(body) },
		signal,
	);
	if (result.status === 401) {
		window.dispatchEvent(new Event("revoked"));
		throw Error(tr("访问已撤销，请移除此电脑并重新配对。"));
	}
	if (result.status === 403)
		throw Error(tr("请在电脑的「设置 → 手机连接」中检查授权并确认已更新桌面端。"));
	return new Response(result.data, {
		status: result.status,
		headers: { "Content-Type": "application/json" },
	});
}
