import { useQuery } from "@tanstack/react-query";
import { getName, getVersion } from "@tauri-apps/api/app";
import { phone, send } from "./phone/bridge";

declare const __SOURCE_REVISION__: string;

// The same web assets ship in both editions. Read the installed package locally.
async function appInfo() {
	if (phone) return send<{ name: string; version: string }>({ action: "appInfo" });
	const [name, version] = await Promise.all([getName(), getVersion()]);
	return { name, version };
}

export function AppBuild({ heading = false }: { heading?: boolean }) {
	const { data } = useQuery({
		queryKey: ["appInfo"],
		queryFn: appInfo,
		staleTime: Infinity,
	});
	if (!data) return heading ? <h1>One IDE</h1> : null;
	const revision = __SOURCE_REVISION__ ? ` (${__SOURCE_REVISION__})` : "";
	const version = `v${data.version}${revision}`;
	return heading ? (
		<>
			<h1>{data.name}</h1>
			<small>{version}</small>
		</>
	) : (
		<small>{`${data.name} ${version}`}</small>
	);
}
