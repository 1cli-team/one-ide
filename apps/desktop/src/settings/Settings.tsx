import { tr, language, setLanguage } from "../i18n";
import { useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, type Agent, type Project, type State } from "../api";
import { AppBuild } from "../AppBuild";
import { MemorySettings } from "./MemorySettings";
import { Appearance } from "./Appearance";
import { Usage } from "./Usage";
import { MobileSettings } from "./MobileSettings";
import { phone } from "../phone/bridge";
import { ForgetComputer, PairedComputer } from "../phone/Session";
import { AgentMark, agentName, Button, Icon, Loader, Problem, Tip } from "../ui";

export function Settings({
	agents,
	projects,
	mobile,
	close,
	backLabel,
}: {
	agents: Agent[];
	projects: Project[];
	mobile?: State["mobile"];
	close: () => void;
	backLabel: string;
}) {
	const [tab, setTab] = useState<Tabs.Tab.Value>(phone ? "connection" : "agents");
	return (
		<main className="settingsPage">
			<header data-tauri-drag-region="deep">
				<Tip label={backLabel + " (Esc)"}>
					<button autoFocus onClick={close}>
						<Icon name="back" />
						{backLabel}
					</button>
				</Tip>
			</header>
			<Tabs.Root className="settingsTabs" value={tab} onValueChange={setTab}>
				<div className="settingsHeading">
					<div className="settingsContent">
						<div className="line settingsTitle">
							<h1>{tr("设置")}</h1>
							<Appearance />
							<div className="languages" role="group" aria-label={tr("语言")}>
								{(["zh-CN", "en"] as const).map((lang) => (
									<button
										key={lang}
										lang={lang}
										aria-pressed={language === lang}
										onClick={() => setLanguage(lang)}
									>
										{lang === "en" ? "English" : "中文"}
									</button>
								))}
							</div>
						</div>
						<Tabs.List className="settingsNav" aria-label={tr("设置分类")} activateOnFocus>
							{phone ? (
								<Tabs.Tab value="connection">
									<Icon name="link" />
									{tr("连接设置")}
								</Tabs.Tab>
							) : (
								<>
									<Tabs.Tab value="agents">
										<Icon name="model" />
										{tr("本地 Agent")}
									</Tabs.Tab>
									<Tabs.Tab value="memory">
										<Icon name="history" />
										{tr("记忆")}
									</Tabs.Tab>
									<Tabs.Tab value="mobile">
										<Icon name="link" />
										{tr("手机连接")}
									</Tabs.Tab>
								</>
							)}
							<Tabs.Tab value="usage">
								<Icon name="board" />
								{tr("统计分析")}
							</Tabs.Tab>
							<Tabs.Indicator className="settingsUnderline" />
						</Tabs.List>
					</div>
				</div>
				{phone ? (
					<Tabs.Panel value="connection" className="scroll">
						<div className="settingsContent phonePreferences">
							<AppBuild />
							<PairedComputer />
							{mobile && (
								<div className="phoneAccess">
									{mobile.pairingRef && <h3>{tr("配对编号 %@", mobile.pairingRef)}</h3>}
									{mobile.root ? (
										<>
											<small>{tr("可打开和新建项目的目录")}</small>
											<bdi dir="ltr">{mobile.root}</bdi>
										</>
									) : (
										<p>{tr("未授权项目目录")}</p>
									)}
									<p>
										{mobile.commands
											? tr("已允许运行命令和查看日志")
											: tr("未授权运行命令和查看日志")}
									</p>
								</div>
							)}
							<p>{tr("配对后可自动重连，电脑需保持唤醒并运行 One IDE。")}</p>
							<p>{tr("请在电脑端安装和登录 Agent，并在「手机连接」中管理项目目录和命令权限。")}</p>
							<ForgetComputer />
						</div>
					</Tabs.Panel>
				) : (
					<>
						<Tabs.Panel value="agents" className="scroll" keepMounted>
							<div className="settingsContent">
								<ul className="agentRows">
									{agents.map((agent) => (
										<AgentRow key={agent.name} agent={agent} />
									))}
								</ul>
							</div>
						</Tabs.Panel>
						<Tabs.Panel value="memory" className="scroll" keepMounted>
							<div className="settingsContent">
								<MemorySettings active={tab === "memory"} />
							</div>
						</Tabs.Panel>
						<Tabs.Panel value="mobile" className="scroll" keepMounted>
							<div className="settingsContent">
								<MobileSettings active={tab === "mobile"} />
							</div>
						</Tabs.Panel>
					</>
				)}
				<Tabs.Panel value="usage" className="scroll" keepMounted>
					<div className="settingsContent">
						<Usage projects={projects} active={tab === "usage"} />
					</div>
				</Tabs.Panel>
			</Tabs.Root>
		</main>
	);
}

function AgentRow({ agent }: { agent: Agent }) {
	const [confirm, setConfirm] = useState(false);
	const { name, version, installing, loggingIn } = agent;
	const label = agentName(name);
	const manage = useMutation({
		mutationFn: (action: "login" | "install" | "remove") => {
			cancel.reset();
			return api("/agents/" + action, { agent: name });
		},
	});
	const login = loggingIn || (manage.isPending && manage.variables === "login");
	const cancel = useMutation({ mutationFn: () => api("/agents/login/cancel", { agent: name }) });
	const pending = installing || manage.isPending || loggingIn;
	const status = useQuery({
		queryKey: ["agentStatus", name, version],
		queryFn: () =>
			api<{ cliVersion: string; auth: "signedIn" | "signedOut" | "unknown" }>(
				"/agents/status?agent=" + encodeURIComponent(name),
			),
		enabled: !!version && !pending,
		refetchOnWindowFocus: true,
		retry: false,
	});
	const signedIn = status.data?.auth === "signedIn";
	const auth = status.isError
		? tr("检查失败")
		: status.isPending
			? tr("检查中")
			: signedIn
				? tr("已登录")
				: status.data.auth === "signedOut"
					? tr("未登录")
					: tr("状态未知");
	return (
		<li>
			<div className="line">
				<div className="actions agentIdentity">
					<AgentMark name={name} />
					<div>
						<h2>{label}</h2>
						<small>
							{version && status.data && <span>CLI {status.data.cliVersion}</span>}
							<span>
								{name === "AGY" || name === "Cursor" || name === "OpenCode"
									? tr("原生 ACP")
									: version
										? "ACP " + version
										: tr("CLI 与 ACP 适配器")}
							</span>
						</small>
					</div>
				</div>
				<div className="actions agentControls">
					{login ? (
						<>
							<span role="status" className="muted actions">
								<Loader />
								{tr("等待浏览器授权")}
							</span>
							<Button
								className="secondary"
								disabled={!loggingIn}
								busy={cancel.isPending}
								onClick={() => cancel.mutate()}
							>
								{tr("取消登录")}
							</Button>
						</>
					) : pending ? (
						<span role="status" className="muted actions">
							<Loader />
							{tr("处理中")}
						</span>
					) : confirm && version ? (
						<>
							<button onClick={() => setConfirm(false)}>{tr("取消")}</button>
							<button
								className="danger"
								onClick={() => {
									setConfirm(false);
									manage.mutate("remove");
								}}
							>
								{tr("确认卸载 %@", label)}
							</button>
						</>
					) : (
						<>
							<span className="agentStatus muted">
								{version && signedIn && <Icon name="success" />}
								{version ? auth : tr("未安装")}
							</span>
							{version ? (
								<>
									{!signedIn && !status.isError && (
										<button
											className="secondary"
											onClick={() => manage.mutate("login")}
											aria-label={tr("登录 %@", label)}
											disabled={status.isPending}
										>
											{tr("登录")}
										</button>
									)}
									<Menu.Root>
										<Menu.Trigger className="secondary" aria-label={tr("管理 %@", label)}>
											{tr("管理")}
											<Icon name="chevron-down" />
										</Menu.Trigger>
										<Menu.Portal>
											<Menu.Positioner className="over" sideOffset={4} align="end">
												<Menu.Popup className="menu agentMenu" aria-label={label}>
													<Menu.Item
														className="option"
														disabled={status.isFetching}
														onClick={() => {
															manage.reset();
															cancel.reset();
															void status.refetch();
														}}
													>
														<Icon name="regenerate" />
														{tr("刷新登录状态")}
													</Menu.Item>
													{signedIn && (
														<Menu.Item className="option" onClick={() => manage.mutate("login")}>
															<Icon name="user" />
															{tr("重新登录")}
														</Menu.Item>
													)}
													<Menu.Item className="option" onClick={() => manage.mutate("install")}>
														<Icon name="download" />
														{tr("更新")}
													</Menu.Item>
													<Menu.Separator />
													<Menu.Item className="option" onClick={() => setConfirm(true)}>
														<Icon name="trash" />
														{tr("卸载")}
													</Menu.Item>
												</Menu.Popup>
											</Menu.Positioner>
										</Menu.Portal>
									</Menu.Root>
								</>
							) : (
								<button
									className="secondary"
									onClick={() => manage.mutate("install")}
									aria-label={tr("安装 %@", label)}
								>
									<Icon name="download" />
									{tr("安装")}
								</button>
							)}
						</>
					)}
				</div>
			</div>
			<Problem error={manage.error || cancel.error || (!pending && version && status.error)} />
		</li>
	);
}
