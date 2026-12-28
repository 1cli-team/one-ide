import { tr } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { Action, Button, Choice, date, Problem, Reveal } from "../ui";

type Status = {
	hosts: string[];
	running: boolean;
	retrying: boolean;
	inviting: boolean;
	legacyCertificate: boolean;
	address: string;
	problem: string;
	devices: { id: string; name: string; created: number; root: string; commands: number }[];
};
type Invitation = { png: string; code: string; expires: number };

function PairingInvite({ invite, cancel }: { invite: Invitation; cancel: () => void }) {
	const [copy, setCopy] = useState<"copied" | "failed">();
	useEffect(() => {
		if (copy !== "copied") return;
		const timer = window.setTimeout(() => setCopy(undefined), 2500);
		return () => window.clearTimeout(timer);
	}, [copy]);

	async function copyDetails() {
		try {
			await navigator.clipboard.writeText(invite.code);
			setCopy("copied");
		} catch {
			setCopy("failed");
		}
	}

	return (
		<div className="pairing line">
			<img src={"data:image/png;base64," + invite.png} alt={tr("One IDE 一次性配对二维码")} />
			<div>
				<h3 aria-live="polite">
					{copy === "copied" ? tr("配对信息已复制") : tr("用手机上的 One IDE 扫码")}
				</h3>
				<small>{tr("两分钟内有效，仅限一次，请勿分享。")}</small>
				<div className="actions">
					<button className="secondary" onClick={copyDetails}>
						{tr("复制配对信息")}
					</button>
					<button onClick={cancel}>{tr("取消配对")}</button>
				</div>
				{copy === "failed" && <Problem error={tr("无法复制，请直接扫码")} />}
			</div>
		</div>
	);
}

function network(ip: string) {
	const [first, second] = ip.split(".").map(Number);
	if (first === 100 && second >= 64 && second <= 127) return "虚拟网络";
	return first === 127 ? "仅模拟器" : "局域网";
}

export function MobileSettings({ active }: { active: boolean }) {
	const [selected, select] = useState("");
	const [port, setPort] = useState<string>();
	const [advanced, setAdvanced] = useState(false);
	const [invite, setInvite] = useState<Invitation>();
	const status = useQuery({
		queryKey: ["mobile"],
		enabled: active || !!invite,
		queryFn: () => api<Status>("/mobile"),
		refetchInterval: (query) => {
			if (invite || query.state.data?.retrying) return 1500;
			return query.state.data?.running ? 5000 : false;
		},
	});
	const data = status.data;
	const [saved, previous] = data?.address.split(":") ?? [];
	const hosts = data?.hosts ?? [];
	const host =
		selected ||
		(hosts.includes(saved)
			? saved
			: hosts.find((h) => network(h) === "虚拟网络") ||
				hosts.find((h) => network(h) === "局域网") ||
				hosts[0] ||
				"");
	const number = port ?? previous ?? "7347";
	const address = host ? host + ":" + number : "";
	const validPort = /^\d+$/.test(number) && Number(number) >= 1024 && Number(number) <= 65535;
	const manage = useMutation({
		gcTime: 0,
		mutationFn: async (action: "start" | "stop" | "invite" | "cancel" | "pair") => {
			revoke.reset();
			access.reset();
			if (action === "pair") {
				await api("/mobile/start", { path: address });
				return api<Invitation>("/mobile/invite", {});
			}
			return api<Invitation | null>("/mobile/" + action, { path: address });
		},
		onError: async (_, action) => {
			const { data } = await status.refetch();
			// The live listener status owns the error until the address returns.
			if ((action === "invite" || action === "pair") && data?.retrying) manage.reset();
		},
		onSuccess: async (result) => {
			await status.refetch();
			setAdvanced(false);
			setInvite(result ?? undefined);
		},
	});
	const revoke = useMutation({
		mutationFn: (id: string) => {
			manage.reset();
			access.reset();
			return api("/mobile/revoke", { id });
		},
		onSuccess: () => status.refetch(),
	});
	const access = useMutation({
		mutationFn: async ({
			device,
			action,
		}: {
			device: Status["devices"][number];
			action: "folder" | "clear" | "toggle";
		}) => {
			manage.reset();
			revoke.reset();
			if (action === "toggle") {
				await api("/mobile/access", { id: device.id, commands: !device.commands });
				return;
			}
			const root =
				action === "clear"
					? ""
					: await open({
							directory: true,
							defaultPath: device.root || undefined,
							title: tr("允许这台手机在此目录内打开和新建项目"),
						});
			if (root !== null) await api("/mobile/access", { id: device.id, root });
		},
		onSuccess: () => status.refetch(),
	});
	const invitingRef = useRef(false);
	invitingRef.current = !!invite && !!data?.inviting;
	useEffect(() => {
		if (invite && !data?.inviting) {
			setInvite(undefined);
		}
	}, [invite, data?.inviting]);
	useEffect(() => {
		return () => {
			if (invitingRef.current) void api("/mobile/cancel", {}).catch(() => {});
		};
	}, []);
	return (
		<div>
			<div className="mobileConfig">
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
								{data.retrying ? tr("正在等待网络或端口恢复") : tr("%@已开启", tr(network(saved)))}
							</h2>
							<small>https://{data.address}</small>
						</div>
						{data.running && (
							<button
								className="primary"
								disabled={manage.isPending || !!invite}
								onClick={() => manage.mutate("invite")}
							>
								{tr("配对手机")}
							</button>
						)}
						<button disabled={manage.isPending} onClick={() => manage.mutate("stop")}>
							{tr("关闭连接")}
						</button>
					</div>
				) : (
					data && (
						<form
							onSubmit={(e) => {
								e.preventDefault();
								if (!manage.isPending && validPort && hosts.includes(host))
									manage.mutate(data.devices.length ? "start" : "pair");
							}}
						>
							<div className="line">
								<div className="hostSelect">
									<Choice
										label={tr("监听地址")}
										value={host}
										onChange={select}
										options={hosts.map((ip) => ({ value: ip, label: tr(network(ip)) + "  " + ip }))}
									/>
								</div>
								<Action name="options" label={tr("连接选项")} run={() => setAdvanced(!advanced)} />
								<Button
									type="submit"
									className="primary"
									busy={manage.isPending}
									disabled={!hosts.includes(host) || !validPort}
								>
									{data.devices.length ? tr("开启连接") : tr("开启并配对")}
								</Button>
							</div>
							<Reveal open={advanced || !validPort}>
								<div className="line mobileOptions">
									<label className="line">
										{tr("端口")}
										<input
											className="mobilePort"
											type="number"
											min="1024"
											max="65535"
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
											void status.refetch();
										}}
									/>
									<small>{tr("远程连接时，两端需接入同一私有网络，如 Tailscale。")}</small>
								</div>
							</Reveal>
						</form>
					)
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
				{!data?.running &&
					!data?.retrying &&
					!!data?.devices.length &&
					data.address !== address && (
						<small>{tr("更换地址或端口后，所有手机都需要重新配对。")}</small>
					)}
				{data?.problem && !data.retrying && (
					<button onClick={() => manage.mutate("stop")}>{tr("取消启动时自动连接")}</button>
				)}
				{invite && data?.inviting && (
					<PairingInvite invite={invite} cancel={() => manage.mutate("cancel")} />
				)}
				{!!data?.devices.length && <h2 className="devicesHeading">{tr("已配对设备")}</h2>}
				{data?.devices.map((d) => (
					<div className="pairedDevice" key={d.id}>
						<div className="line">
							<span className="clip">{d.name}</span>
							<small>{tr("%@ 配对", date(d.created))}</small>
							<button disabled={revoke.isPending} onClick={() => revoke.mutate(d.id)}>
								{tr("撤销访问")}
							</button>
						</div>
						<div className="line">
							<span className="clip" title={d.root}>
								{d.root || tr("未授权项目目录")}
							</span>
							<button
								className="secondary"
								disabled={access.isPending}
								onClick={() => access.mutate({ device: d, action: "folder" })}
							>
								{d.root ? tr("更换目录") : tr("选择项目目录")}
							</button>
							{d.root && (
								<button
									disabled={access.isPending}
									onClick={() => access.mutate({ device: d, action: "clear" })}
								>
									{tr("移除目录")}
								</button>
							)}
						</div>
						{d.root && (
							<small>{tr("可在此目录打开和新建项目，移除授权不影响已打开的项目。")}</small>
						)}
						<div className="line">
							<span className="commandAccess">{tr("运行 One CLI 命令和查看日志")}</span>
							<button
								type="button"
								className="switch"
								role="switch"
								aria-label={tr("%@ 的命令权限", d.name)}
								aria-checked={!!d.commands}
								disabled={access.isPending}
								onClick={() => access.mutate({ device: d, action: "toggle" })}
							>
								<span />
							</button>
						</div>
						<small>{tr("以当前电脑用户身份运行所有已打开项目的命令。")}</small>
					</div>
				))}
				<Problem
					error={status.error || manage.error || revoke.error || access.error || data?.problem}
				/>
			</div>
		</div>
	);
}
