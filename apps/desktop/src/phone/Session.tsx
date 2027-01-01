import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { tr, useLanguage } from "../i18n";
import { client, type State } from "../api";
import { AppBuild } from "../AppBuild";
import { Button, isIMEEvent, Loader, Problem, Sheet } from "../ui";
import mark from "../one.svg";
import { send } from "./bridge";
import "./phone.css";

type Computer = { address: string; pairingRef?: string; revoked?: boolean };
const ComputerContext = createContext<Computer | null>(null);
// Pairing identity survives a failed workspace refresh. Its grants need a live snapshot.
export const PhoneAccessIssue = createContext<string | undefined>(undefined);

function ComputerDetails({ address, pairingRef, revoked }: Computer) {
	return (
		<div className="pairedComputer">
			{!revoked && <h3>{tr("已配对的电脑")}</h3>}
			<bdi dir="ltr">https://{address}</bdi>
			{pairingRef && <h3>{tr("配对编号 %@", pairingRef)}</h3>}
		</div>
	);
}

export function PairedComputer({ pairingRef }: { pairingRef?: string }) {
	const computer = useContext(ComputerContext);
	if (!computer) return null;
	return (
		<ComputerDetails address={computer.address} pairingRef={pairingRef ?? computer.pairingRef} />
	);
}

export function PhoneReconnect({ error }: { error: Error | null }) {
	// Retain the last failure so the controls don't move while a retry is in flight.
	const [message, setMessage] = useState(error?.message);
	useEffect(() => {
		if (error) setMessage(error.message);
	}, [error]);
	return (
		<>
			<AppBuild />
			<PairedComputer />
			<Problem error={message} />
		</>
	);
}

export function PhoneProjectAccess({
	mobile,
	retry,
}: {
	mobile: State["mobile"];
	retry: ReactNode;
}) {
	const issue = useContext(PhoneAccessIssue);
	const computer = useContext(ComputerContext);
	if (!issue && mobile?.root !== "") return null;
	const pairingRef = mobile?.pairingRef ?? computer?.pairingRef;
	return (
		<div className="phoneAccess" aria-live="polite">
			{pairingRef && <bdi>{tr("配对编号 %@", pairingRef)}</bdi>}
			<p>{issue ?? tr("要添加项目，请在电脑的「设置 → 手机连接」中共享目录。")}</p>
			{retry}
		</div>
	);
}

export function PhoneAccess({
	mobile,
	welcome = false,
}: {
	mobile: State["mobile"];
	welcome?: boolean;
}) {
	const issue = useContext(PhoneAccessIssue);
	return (
		<div className="phoneAccess" aria-live="polite">
			{welcome && mobile?.pairingRef && <h3>{tr("配对编号 %@", mobile.pairingRef)}</h3>}
			{issue ? (
				<p>{issue}</p>
			) : mobile?.root ? (
				<>
					<small>{tr("可打开和新建项目的目录")}</small>
					<bdi dir="ltr">{mobile.root}</bdi>
				</>
			) : (
				<p>
					{welcome
						? tr("请在电脑的「设置 → 手机连接」中为这台手机选择项目目录。")
						: tr("未授权项目目录")}
				</p>
			)}
			{!issue && !welcome && mobile && (
				<p>{mobile.commands ? tr("已允许运行命令和查看日志") : tr("未授权运行命令和查看日志")}</p>
			)}
		</div>
	);
}

export function PhoneSession({ children }: { children: ReactNode }) {
	useLanguage();
	const [computer, setComputer] = useState<Computer | null>();
	const [name, setName] = useState("Android");
	const [paste, setPaste] = useState(false);
	const [code, setCode] = useState("");
	const [waitingForComputer, setWaitingForComputer] = useState(false);
	const [error, setError] = useState<unknown>();
	useEffect(() => {
		send<Computer | undefined>({ action: "restore" }).then(
			(saved) => setComputer(saved ?? null),
			(err) => {
				setError(err);
				setComputer(null);
			},
		);
		function reset(event: Event) {
			client.clear();
			localStorage.removeItem("project");
			if (event.type === "forgotten") setComputer(null);
			else setComputer((current) => current && { ...current, revoked: true });
		}
		window.addEventListener("forgotten", reset);
		window.addEventListener("revoked", reset);
		return () => {
			window.removeEventListener("forgotten", reset);
			window.removeEventListener("revoked", reset);
		};
	}, []);
	const pair = useMutation({
		gcTime: 0,
		mutationFn: async () => {
			setError(undefined);
			const invitation = paste
				? code.trim()
				: await send<string>({
						action: "scan",
						prompt: tr("将电脑上的二维码放入框内，放不下就把手机拿远些。"),
					});
			if (!invitation) return;
			setCode("");
			// Back still cancels the viewfinder until it returns an invitation.
			setWaitingForComputer(true);
			return send<Computer>({ action: "pair", name: name.trim() || "Android", code: invitation });
		},
		onSuccess: (paired) => {
			if (paired) {
				setPaste(false);
				setComputer(paired);
			}
		},
		onSettled: () => setWaitingForComputer(false),
	});
	const { reset, isPending } = pair;
	const missingCode = paste && !code.trim();
	const changeMethod = useCallback(
		(manual: boolean) => {
			setPaste(manual);
			setCode("");
			reset();
		},
		[reset],
	);
	useEffect(() => {
		// After submission the native request continues when Android backgrounds the app.
		if (!paste || isPending) return;
		function back(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.defaultPrevented || isIMEEvent(event)) return;
			event.preventDefault();
			changeMethod(false);
		}
		window.addEventListener("keydown", back);
		return () => window.removeEventListener("keydown", back);
	}, [paste, isPending, changeMethod]);
	if (computer === undefined)
		return (
			<div className="empty">
				<Loader />
			</div>
		);
	if (computer && !computer.revoked)
		return <ComputerContext.Provider value={computer}>{children}</ComputerContext.Provider>;
	return (
		<main className="phonePair scroll">
			<form
				className="welcome fields"
				onSubmit={(e) => {
					e.preventDefault();
					if (!isPending && !missingCode) pair.mutate();
				}}
			>
				<img className="brand" src={mark} alt="" />
				<AppBuild heading />
				{computer ? (
					<>
						<ComputerDetails {...computer} />
						<p>{tr("访问已撤销，请移除此电脑并重新配对。")}</p>
						<ForgetComputer revoked />
					</>
				) : (
					<>
						<p>
							{tr("在电脑端打开「设置 → 手机连接」")}
							<br />
							{tr("电脑端首次使用选「开启并配对」，已开启连接时选「配对手机」。")}
						</p>
						<label>
							{tr("设备名称")}
							<input
								value={name}
								placeholder="Android"
								maxLength={32}
								disabled={isPending}
								onChange={(e) => setName(e.target.value)}
							/>
						</label>
						{paste && (
							<label>
								{tr("粘贴配对信息")}
								<input
									type="password"
									enterKeyHint="go"
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									required
									disabled={isPending}
									value={code}
									onChange={(e) => {
										setCode(e.target.value);
										if (pair.isError) reset();
									}}
								/>
							</label>
						)}
						<Button type="submit" className="primary" busy={isPending} disabled={missingCode}>
							{paste ? tr("连接电脑") : tr("扫码连接电脑")}
						</Button>
						<button type="button" disabled={isPending} onClick={() => changeMethod(!paste)}>
							{paste ? tr("返回扫码") : tr("粘贴配对信息")}
						</button>
						<Problem error={pair.error || error} />
						{waitingForComputer ? (
							<small role="status">{tr("正在等待电脑回复。按返回键后，配对会在后台继续。")}</small>
						) : (
							<small>
								{tr(
									"同一局域网可直接扫码。远程使用时，两端都需连接 Tailscale 等私有网络，电脑端选择对应地址。",
								)}
							</small>
						)}
					</>
				)}
			</form>
		</main>
	);
}

export function ForgetComputer({ revoked = false }: { revoked?: boolean }) {
	const [confirm, setConfirm] = useState(false);
	const forget = useMutation({
		mutationFn: () => send({ action: "forget" }),
		onSuccess: () => {
			setConfirm(false);
			window.dispatchEvent(new Event("forgotten"));
		},
	});
	return (
		<>
			<button className="danger" type="button" onClick={() => setConfirm(true)}>
				{tr("移除此电脑")}
			</button>
			{confirm && (
				<Sheet title={tr("移除此电脑")} close={() => setConfirm(false)}>
					<p>
						{revoked
							? tr("电脑已撤销访问。移除本机保存的连接后即可重新配对。")
							: tr("仅从此手机中删除连接。请在电脑设置中撤销访问。")}
					</p>
					<Problem error={forget.error} />
					<footer>
						<button type="button" onClick={() => setConfirm(false)}>
							{tr("取消")}
						</button>
						<Button
							type="button"
							busy={forget.isPending}
							className="danger"
							onClick={() => forget.mutate()}
						>
							{tr("移除此电脑")}
						</Button>
					</footer>
				</Sheet>
			)}
		</>
	);
}
