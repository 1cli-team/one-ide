import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { tr, useLanguage } from "../i18n";
import { client } from "../api";
import { AppBuild } from "../AppBuild";
import { Button, isIMEEvent, Loader, Problem, Sheet } from "../ui";
import mark from "../one.svg";
import { send } from "./bridge";
import "./phone.css";

const ComputerAddress = createContext("");

export function PairedComputer() {
	const address = useContext(ComputerAddress);
	if (!address) return null;
	return (
		<div className="pairedComputer">
			<h3>{tr("已配对的电脑")}</h3>
			<bdi dir="ltr">https://{address}</bdi>
		</div>
	);
}

export function PhoneSession({ children }: { children: ReactNode }) {
	useLanguage();
	const [address, setAddress] = useState<string>();
	const [revoked, setRevoked] = useState(false);
	const [name, setName] = useState("Android");
	const [paste, setPaste] = useState(false);
	const [code, setCode] = useState("");
	const [error, setError] = useState<unknown>();
	useEffect(() => {
		send<string>({ action: "restore" }).then(setAddress, (err) => {
			setError(err);
			setAddress("");
		});
		function reset(event: Event) {
			client.clear();
			localStorage.removeItem("project");
			setRevoked(event.type === "revoked");
			setAddress("");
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
				: await send<string>({ action: "scan", prompt: tr("对准电脑上的配对二维码") });
			if (!invitation) return;
			setCode("");
			return send<string>({ action: "pair", name: name.trim() || "Android", code: invitation });
		},
		onSuccess: (endpoint) => {
			if (endpoint) {
				setPaste(false);
				setAddress(endpoint);
			}
		},
	});
	const { reset, isPending } = pair;
	const changeMethod = useCallback(
		(manual: boolean) => {
			setPaste(manual);
			setCode("");
			reset();
		},
		[reset],
	);
	useEffect(() => {
		if (!paste) return;
		function back(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.defaultPrevented || isIMEEvent(event)) return;
			event.preventDefault();
			if (!isPending) changeMethod(false);
		}
		window.addEventListener("keydown", back);
		return () => window.removeEventListener("keydown", back);
	}, [paste, isPending, changeMethod]);
	if (address === undefined)
		return (
			<div className="empty">
				<Loader />
			</div>
		);
	if (address)
		return <ComputerAddress.Provider value={address}>{children}</ComputerAddress.Provider>;
	return (
		<main className="phonePair scroll">
			<form
				className="welcome fields"
				onSubmit={(e) => {
					e.preventDefault();
					if (!pair.isPending) pair.mutate();
				}}
			>
				<img className="brand" src={mark} alt="" />
				<AppBuild heading />
				{revoked ? (
					<>
						<p>{tr("访问已撤销，请移除此电脑并重新配对。")}</p>
						<ForgetComputer />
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
									value={code}
									onChange={(e) => setCode(e.target.value)}
								/>
							</label>
						)}
						<Button type="submit" className="primary" busy={pair.isPending}>
							{paste ? tr("连接电脑") : tr("扫码连接电脑")}
						</Button>
						<button type="button" disabled={pair.isPending} onClick={() => changeMethod(!paste)}>
							{paste ? tr("返回扫码") : tr("粘贴配对信息")}
						</button>
						<Problem error={pair.error || error} />
						<small>
							{tr(
								"同一局域网可直接扫码。远程使用时，两端都需连接 Tailscale 等私有网络，电脑端选择对应地址。",
							)}
						</small>
					</>
				)}
			</form>
		</main>
	);
}

export function ForgetComputer() {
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
					<p>{tr("仅从此手机中删除连接。请在电脑设置中撤销访问。")}</p>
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
