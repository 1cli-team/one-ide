import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Project } from "../api";
import { tr } from "../i18n";
import { Icon, Loader, Problem, Sheet } from "../ui";

type Item = { name: string; folder: boolean; link: boolean };
type Props = {
	root: string;
	project?: Project;
	close: () => void;
	choose: (path: string) => void;
};

// Project creation/opening uses paths relative to a device grant. A goal's
// workspace is an absolute desktop path inside an already open project.
export function FolderPicker({ root, project, close, choose }: Props) {
	const [parts, setParts] = useState<string[]>([]);
	const path = parts.join("/");
	const folders = useQuery({
		queryKey: ["folders", project?.id, root, path],
		queryFn: async ({ signal }) => {
			const query = new URLSearchParams({ path });
			if (!project) return api<string[]>("/projects/folders?" + query, undefined, signal);
			query.set("project", project.id);
			const items = await api<Item[]>("/projects/tree?" + query, undefined, signal);
			return items.filter((item) => item.folder && !item.link).map((item) => item.name);
		},
	});
	const sep = root.includes("\\") ? "\\" : "/";
	const absolute = path ? root.replace(/[\\/]$/, "") + sep + parts.join(sep) : root;
	return (
		<Sheet title={tr("选择目录")} close={close}>
			<div className="phoneFolders">
				<button type="button" disabled={!parts.length} onClick={() => setParts(parts.slice(0, -1))}>
					<Icon name="chevron-left" />
					<span className="clip">{absolute}</span>
				</button>
				<div className="scroll">
					{folders.isPending && <Loader />}
					{folders.error && (
						<>
							<Problem error={folders.error} />
							<button type="button" onClick={() => folders.refetch()}>
								{tr("重试")}
							</button>
						</>
					)}
					{folders.data?.length === 0 && <p className="muted">{tr("没有子目录")}</p>}
					{folders.data?.map((name) => (
						<button
							className="nav"
							key={name}
							type="button"
							onClick={() => setParts([...parts, name])}
						>
							<Icon name="folder" />
							<span className="clip">{name}</span>
							<Icon name="chevron-right" />
						</button>
					))}
				</div>
				<footer>
					<button
						className="primary"
						type="button"
						disabled={!folders.isSuccess}
						onClick={() => {
							choose(project ? absolute : path);
							close();
						}}
					>
						{tr("选择此目录")}
					</button>
				</footer>
			</div>
		</Sheet>
	);
}
