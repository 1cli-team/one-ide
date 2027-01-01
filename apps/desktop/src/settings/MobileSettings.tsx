import { tr } from "../i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { AppBuild } from "../AppBuild";
import { Action, Button, Choice, date, Problem, Reveal, Sheet } from "../ui";

type Status = {
	hosts: string[];
	adapters?: Record<string, string[]>;
	running: boolean;
	retrying: boolean;
	inviting: boolean;
	confirming?: boolean;
	confirmationExpired?: boolean;
	legacyCertificate: boolean;
	address: string;
	problem: string;
	devices: {
		id: string;
		name: string;
		pairingRef?: string;
		created: number;
		root: string;
		commands: number;
	}[];
};
type Invitation = { png: string; code: string; expires: number };
type StartConnection = { path: string; pair: boolean; replaceAddress?: string };
type ConnectionAction = StartConnection | "stop" | "invite" | "cancel";

function requestsInvite(action: ConnectionAction) {
	return typeof action === "string" ? action === "invite" : action.pair;
}

function PairingPanel({
	invite,
	confirming,
	cancel,
}: {
	invite?: Invitation;
	confirming: boolean;
	cancel: () => void;
}) {
	const [copy, setCopy] = useState<"copied" | "failed">();
	const [enlarged, setEnlarged] = useState(false);
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		// Use the local service's deadline even after the computer wakes from sleep.
		function tick() {
			setNow(Date.now());
		}
		const timer = window.setInterval(tick, 1000);
		document.addEventListener("visibilitychange", tick);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, []);
	useEffect(() => {
		if (copy !== "copied") return;
		const timer = window.setTimeout(() => setCopy(undefined), 2500);
		return () => window.clearTimeout(timer);
	}, [copy]);

	async function copyDetails() {
		if (!invite || confirming) return;
		if (Date.now() >= invite.expires * 1000) {
			setNow(Date.now());
			return;
		}
		try {
			await navigator.clipboard.writeText(invite.code);
			setCopy("copied");
		} catch {
			setCopy("failed");
		}
	}

	// Submission consumes the QR without extending the original deadline.
	const seconds = invite ? invite.expires - Math.floor(now / 1000) : 0;
	const remaining =
		seconds > 0
			? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
			: undefined;
	if (invite && !remaining) {
		return <small>{confirming ? tr("正在读取连接状态") : tr("配对码已过期")}</small>;
	}
	if (confirming) {
		return (
			<div className="pairing line">
				<div>
					<h3 role="status">{tr("正在等手机确认配对")}</h3>
					{remaining && (
						<small role="timer">{tr("剩余 %@，切换设置标签不影响配对。", remaining)}</small>
					)}
					<small>{tr("退出设置会取消本次配对。若连接中断，请生成新配对码。")}</small>
				</div>
				<button onClick={cancel}>{tr("取消配对")}</button>
			</div>
		);
	}
	if (!invite || !remaining) return null;
	const timer = <small role="timer">{tr("剩余 %@，仅限一次，请勿分享。", remaining)}</small>;
	const png = "data:image/png;base64," + invite.png;
	return (
		<div className="pairing line">
			<img srcSet={png + " 2x"} alt={tr("One IDE 一次性配对二维码")} draggable={false} />
			<div>
				<h3 aria-live="polite">
					{copy === "copied" ? tr("配对信息已复制") : tr("用手机上的 One IDE 扫码")}
				</h3>
				{timer}
				<small>
					{tr("切换标签时倒计时继续。退出设置或生成新码后，当前二维码和已复制的配对信息将失效。")}
				</small>
				<div className="actions">
					<button
						className="secondary"
						aria-haspopup="dialog"
						aria-expanded={enlarged}
						onClick={() => setEnlarged(true)}
					>
						{tr("放大二维码")}
					</button>
					<button className="secondary" onClick={copyDetails}>
						{tr("复制配对信息")}
					</button>
					<button onClick={cancel}>{tr("取消配对")}</button>
				</div>
				{copy === "failed" && <Problem error={tr("无法复制，请直接扫码")} />}
			</div>
			{enlarged && (
				<Sheet title={tr("用手机上的 One IDE 扫码")} close={() => setEnlarged(false)}>
					<div className="pairingZoom">
						<img src={png} alt={tr("放大的一次性配对二维码")} draggable={false} />
						{timer}
					</div>
				</Sheet>
			)}
		</div>
	);
}

function network(ip: string) {
	const [first, second] = ip.split(".").map(Number);
	if (first === 100 && second >= 64 && second <= 127) return "虚拟网络";
	return first === 127 ? "仅模拟器" : "局域网";
}

function ConnectionForm({
	data,
	busy,
	start,
	refresh,
}: {
	data: Status;
	busy: boolean;
	start: (settings: StartConnection) => void;
	refresh: () => void;
}) {
	const [selected, select] = useState("");
	const [port, setPort] = useState<string>();
	const [advanced, setAdvanced] = useState(false);
	const [replacement, setReplacement] = useState<{ path: string; replaceAddress: string }>();
	const [saved, previous] = data.address.split(":");
	const { hosts } = data;
	const paired = data.devices.length > 0;
	// A temporary network change must not select a different endpoint for paired phones.
	const host =
		selected ||
		(paired || hosts.includes(saved)
			? saved
			: hosts.find((h) => network(h) === "虚拟网络") ||
				hosts.find((h) => network(h) === "局域网") ||
				hosts[0] ||
				"");
	const unavailable = !!host && !hosts.includes(host);
	const options = hosts.map((ip) => {
		const kind = network(ip);
		const name = kind === "仅模拟器" ? tr(kind) : data.adapters?.[ip]?.join(", ") || tr(kind);
		return { value: ip, label: ip + " · " + name };
	});
	if (unavailable) options.unshift({ value: host, label: tr("%@（暂不可用）", host) });
	const number = port ?? previous ?? "7347";
	const portNumber = Number(number);
	const address = host + ":" + portNumber;
	const validPort = /^\d+$/.test(number) && portNumber >= 1024 && portNumber <= 65535;
	const changing = paired && (host !== saved || portNumber !== Number(previous));
	const canStart = !!host && !unavailable && validPort;

	function reset() {
		select("");
		setPort(undefined);
		setReplacement(undefined);
	}
	return (
		<>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					if (busy || !canStart) return;
					if (changing) setReplacement({ path: address, replaceAddress: data.address });
					else start({ path: address, pair: !paired });
				}}
			>
				<div className="line">
					<div className="hostSelect" title={options.find((o) => o.value === host)?.label}>
						<Choice label={tr("监听地址")} value={host} onChange={select} options={options} />
					</div>
					<Action name="options" label={tr("连接选项")} run={() => setAdvanced(!advanced)} />
					<Button type="submit" className="primary" busy={busy} disabled={!canStart}>
						{changing ? tr("更换连接…") : paired ? tr("开启连接") : tr("开启并配对")}
					</Button>
				</div>
				<Reveal open={advanced || !validPort || unavailable}>
					<div className="line mobileOptions">
						<label className="line">
							{tr("端口")}
							<input
								className="mobilePort"
								type="text"
								inputMode="numeric"
								aria-label={tr("手机连接端口")}
								aria-invalid={!validPort}
								required
								value={number}
								onChange={(e) => setPort(e.target.value)}
							/>
						</label>
						<Action
							name="regenerate"
							label={tr("刷新网络地址")}
							run={() => {
								select("");
								refresh();
							}}
						/>
						<small>
							{!validPort
								? tr("端口请输入 1024 至 65535 之间的整数。")
								: unavailable
									? tr("请接入原网络后刷新地址，或手动选择其他地址。")
									: tr("远程连接时，两端需接入同一私有网络，如 Tailscale。")}
						</small>
					</div>
				</Reveal>
			</form>
			{replacement && (
				<Sheet title={tr("更换手机连接？")} close={() => setReplacement(undefined)}>
					<p>{tr("从 %@ 更换为 %@。", replacement.replaceAddress, replacement.path)}</p>
					<p>{tr("所有手机都需要重新配对，项目目录和命令权限将重置。电脑上的项目不受影响。")}</p>
					<footer>
						<button onClick={reset}>{tr("保留原设置")}</button>
						<Button
							className="danger"
							busy={busy}
							onClick={() => {
								setReplacement(undefined);
								start({ ...replacement, pair: true });
							}}
						>
							{tr("更换并配对")}
						</Button>
					</footer>
				</Sheet>
			)}
		</>
	);
}

type DeviceConfirmation = "enable" | "restore" | "revoke";

function deviceConfirmation(action: DeviceConfirmation) {
	switch (action) {
		case "enable":
			return {
				title: tr("允许运行命令和查看日志？"),
				detail: tr("以当前电脑用户身份运行所有已打开项目的命令。"),
				submit: tr("允许命令访问"),
			};
		case "restore":
			return {
				title: tr("恢复这台手机的工作区访问？"),
				detail: tr(
					"这台手机将能再次访问已打开的项目、执行目标和批准 Agent 请求。命令和日志访问将关闭。",
				),
				submit: tr("确认恢复访问"),
			};
		case "revoke":
			return {
				title: tr("撤销这台手机的访问权限？"),
				detail: tr("这台手机将失去访问权限，再次连接需要重新配对。其他设备不受影响。"),
				submit: tr("确认撤销"),
			};
	}
}

function PairedDevice({
	device,
	refresh,
}: {
	device: Status["devices"][number];
	refresh: () => Promise<unknown>;
}) {
	const { id, name, pairingRef, root, commands } = device;
	// The device list can still return a raw value the phone service cannot
	// read as a grant. Keep revocation and an explicit reset available.
	const commandsKnown = commands === 0 || commands === 1;
	const identity = "device-" + id;
	const label = pairingRef ? name + " (" + tr("配对编号 %@", pairingRef) + ")" : name;
	const [confirm, setConfirm] = useState<DeviceConfirmation>();
	const stale =
		(confirm === "enable" && commands !== 0) || (confirm === "restore" && commandsKnown);
	useEffect(() => {
		if (stale) setConfirm(undefined);
	}, [stale]);
	const access = useMutation({
		mutationFn: async (action: "folder" | "clear" | "enable" | "disable" | "revoke") => {
			if (action === "revoke") return api("/mobile/revoke", { id });
			if (action === "enable" || action === "disable")
				return api("/mobile/access", { id, commands: action === "enable" });
			const folder =
				action === "clear"
					? ""
					: await open({
							directory: true,
							defaultPath: root || undefined,
							title: tr("允许 %@ 在此目录内打开和新建项目", label),
						});
			if (folder !== null) await api("/mobile/access", { id, root: folder });
		},
		onSuccess: refresh,
	});
	const busy = access.isPending;
	const dialog = confirm && !stale ? deviceConfirmation(confirm) : undefined;
	return (
		<div className="pairedDevice" role="group" aria-labelledby={identity}>
			<div className="line">
				<div className="deviceIdentity" id={identity}>
					<span className="clip" title={name}>
						{name}
					</span>
					{pairingRef && <small>{tr("配对编号 %@", pairingRef)}</small>}
				</div>
				<small>{tr("%@ 配对", date(device.created))}</small>
				<button
					aria-label={tr("撤销 %@ 的访问权限", label)}
					disabled={busy}
					onClick={() => setConfirm("revoke")}
				>
					{tr("撤销访问")}
				</button>
			</div>
			<div className="line">
				<bdi className="deviceFolder" dir="ltr">
					{root || tr("未授权项目目录")}
				</bdi>
				<button
					className="secondary"
					aria-label={root ? tr("为 %@ 更换目录", label) : tr("为 %@ 选择项目目录", label)}
					disabled={busy}
					onClick={() => access.mutate("folder")}
				>
					{root ? tr("更换目录") : tr("选择项目目录")}
				</button>
				{root && (
					<button
						aria-label={tr("为 %@ 移除目录", label)}
						disabled={busy}
						onClick={() => access.mutate("clear")}
					>
						{tr("移除目录")}
					</button>
				)}
			</div>
			{root && <small>{tr("可在此目录打开和新建项目，移除授权不影响已打开的项目。")}</small>}
			<div className="line">
				<span className="commandAccess" aria-live="polite">
					{commandsKnown ? tr("运行 One CLI 命令和查看日志") : tr("无法核对命令权限")}
				</span>
				{commandsKnown ? (
					<button
						type="button"
						className="switch"
						role="switch"
						aria-label={tr("%@ 的命令权限", label)}
						aria-checked={commands === 1}
						disabled={busy}
						onClick={() => (commands === 1 ? access.mutate("disable") : setConfirm("enable"))}
					>
						<span />
					</button>
				) : (
					<button
						type="button"
						className="secondary"
						aria-label={tr("恢复 %@ 的工作区访问", label)}
						disabled={busy}
						onClick={() => setConfirm("restore")}
					>
						{tr("恢复工作区访问")}
					</button>
				)}
			</div>
			<small>
				{commandsKnown
					? tr("以当前电脑用户身份运行所有已打开项目的命令。")
					: root
						? tr("恢复访问会关闭命令权限并保留共享目录。若要断开配对，请撤销访问。")
						: tr("恢复访问会关闭命令权限。要让手机添加项目，请另行选择共享目录。")}
			</small>
			<Problem error={access.error} />
			{confirm && dialog && (
				<Sheet title={dialog.title} close={() => setConfirm(undefined)}>
					<p>
						<strong>
							<bdi>{name}</bdi>
						</strong>
					</p>
					{pairingRef && <p>{tr("请核对手机上的配对编号 %@", pairingRef)}</p>}
					<p>{dialog.detail}</p>
					{confirm === "restore" && (
						<p>
							{root ? (
								<>
									<small>{tr("可打开和新建项目的目录")}</small>
									<br />
									<bdi className="deviceFolder" dir="ltr">
										{root}
									</bdi>
								</>
							) : (
								tr("未共享目录，手机仍不能添加项目。")
							)}
						</p>
					)}
					<footer>
						<button onClick={() => setConfirm(undefined)}>{tr("取消")}</button>
						<Button
							className={confirm === "revoke" ? "danger" : "primary"}
							busy={busy}
							onClick={() => {
								access.mutate(confirm === "restore" ? "disable" : confirm);
								setConfirm(undefined);
							}}
						>
							{dialog.submit}
						</Button>
					</footer>
				</Sheet>
			)}
		</div>
	);
}

export function MobileSettings({ open, active }: { open: boolean; active: boolean }) {
	const [invite, setInvite] = useState<Invitation>();
	const [checkingInvite, setCheckingInvite] = useState(false);
	const wantsInvite = useRef(false);
	const status = useQuery({
		queryKey: ["mobile"],
		enabled: open && (active || !!invite),
		queryFn: ({ signal }) => api<Status>("/mobile", undefined, signal),
		refetchInterval: (query) => {
			if (invite || query.state.data?.retrying) return 1500;
			return query.state.data?.running ? 5000 : false;
		},
	});
	const { refetch } = status;
	useLayoutEffect(() => {
		// A phone can finish pairing between polls while a different tab is open.
		if (!open || !active || !wantsInvite.current) {
			setCheckingInvite(false);
			return;
		}
		let current = true;
		setCheckingInvite(true);
		void refetch().then(() => {
			if (current) setCheckingInvite(false);
		});
		return () => {
			current = false;
		};
	}, [open, active, refetch]);
	const data = status.data;
	const host = data?.address.split(":")[0] ?? "";
	const adapters = data?.adapters?.[host]?.join(", ");
	const manage = useMutation({
		// A newly opened Settings page must issue its code after the old page's cancellation.
		scope: { id: "mobile-listener" },
		gcTime: 0,
		mutationFn: async (action: ConnectionAction) => {
			if (action === "invite" && !wantsInvite.current) return null;
			if (typeof action === "string") return api<Invitation | null>("/mobile/" + action, {});
			const { pair, ...settings } = action;
			await api("/mobile/start", settings);
			return pair && wantsInvite.current ? api<Invitation>("/mobile/invite", {}) : null;
		},
		onError: async (_, action) => {
			const { data } = await refetch();
			// The live listener status owns the error until the address returns.
			if (requestsInvite(action) && data?.retrying) manage.reset();
		},
		onSuccess: async (result) => {
			if (result && !wantsInvite.current) return;
			if (!result) wantsInvite.current = false;
			await refetch();
			setInvite(wantsInvite.current && result ? result : undefined);
		},
	});
	const { mutate } = manage;
	function start(action: StartConnection | "invite") {
		// Record intent before the first request, including "Turn on and pair".
		wantsInvite.current = requestsInvite(action);
		mutate(action);
	}
	useEffect(() => {
		if (invite && !data?.inviting && !data?.confirming && !manage.isPending) {
			wantsInvite.current = false;
			setInvite(undefined);
		}
	}, [invite, data?.inviting, data?.confirming, manage.isPending]);
	useLayoutEffect(() => {
		// Reveal keeps the page mounted through the exit animation.
		if (!open) return;
		return () => {
			if (!wantsInvite.current) return;
			wantsInvite.current = false;
			mutate("cancel");
		};
	}, [open, mutate]);
	const pairingBusy = manage.isPending || checkingInvite;
	const showPairing = open && active && !pairingBusy && status.isSuccess;
	return (
		<div>
			<div className="mobileConfig">
				<AppBuild />
				{status.isPending && (
					<div className="usageSkeleton" aria-label={tr("正在读取连接状态")} aria-busy="true">
						<span />
						<span />
					</div>
				)}
				{data?.running || data?.retrying ? (
					<div className="line">
						<div className="networkStatus">
							<h2 aria-live="polite">
								{data.retrying ? tr("正在等待网络或端口恢复") : tr("%@已开启", tr(network(host)))}
							</h2>
							<small>https://{data.address}</small>
							{adapters && (
								<small>
									<bdi className="clip" title={adapters}>
										{adapters}
									</bdi>
								</small>
							)}
						</div>
						{data.running && (
							<button className="primary" disabled={pairingBusy} onClick={() => start("invite")}>
								{(invite && data.inviting) || data.confirming ? tr("生成新配对码") : tr("配对手机")}
							</button>
						)}
						<button disabled={manage.isPending} onClick={() => mutate("stop")}>
							{tr("关闭连接")}
						</button>
					</div>
				) : (
					data && (
						<ConnectionForm
							data={data}
							busy={manage.isPending}
							start={start}
							refresh={() => void refetch()}
						/>
					)
				)}
				{data?.running && network(host) === "仅模拟器" && (
					<small>{tr("连接真机时，请先关闭连接，再选择与手机同网的地址。")}</small>
				)}
				{data && (
					<p className="muted">{tr("已配对的手机可查看全部项目、执行目标和批准 Agent 请求。")}</p>
				)}
				{data?.legacyCertificate && (
					<small>
						{data.devices.length
							? tr(
									"旧证书可能导致安卓配对失败。更新证书需先撤销所有设备的访问，再关闭并重新开启连接。所有手机都要重新配对。",
								)
							: tr("请关闭并重新开启连接以更新旧证书，再配对安卓手机。")}
					</small>
				)}
				{data?.problem && !data.retrying && (
					<button onClick={() => mutate("stop")}>{tr("取消启动时自动连接")}</button>
				)}
				{checkingInvite && <small role="status">{tr("正在读取连接状态")}</small>}
				{showPairing && data?.confirmationExpired && (
					<small role="status">{tr("手机确认超时，未添加设备。请点「配对手机」重新扫码。")}</small>
				)}
				{showPairing && (data?.confirming || (data?.inviting && invite)) && (
					<PairingPanel
						key={manage.submittedAt}
						invite={invite}
						confirming={!!data.confirming}
						cancel={() => mutate("cancel")}
					/>
				)}
				{!!data?.devices.length && <h2 className="devicesHeading">{tr("已配对设备")}</h2>}
				{data?.devices.map((device) => (
					<PairedDevice key={device.id} device={device} refresh={() => refetch()} />
				))}
				<Problem error={status.error || manage.error || data?.problem} />
			</div>
		</div>
	);
}
