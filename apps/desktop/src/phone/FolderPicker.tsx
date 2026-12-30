import { useContext, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Project } from "../api";
import { tr } from "../i18n";
import { Icon, Loader, Problem, Sheet } from "../ui";
import { PhoneAccessIssue } from "./Session";

type Item = { name: string; folder: boolean; link: boolean };
type Props = {
	root: string;
	initialPath?: string;
	project?: Project;
	close: () => void;
	choose: (path: string) => void;
};

// The mobile protocol uses slashes for both grants and project workspaces.
export function remotePath(root: string, relative: string) {
	if (!relative) return root;
	return root.replace(/\/$/, "") + "/" + relative;
}

export function useSharedFolder(root: string | undefined, expectedRoot: string | undefined) {
	const accessIssue = useContext(PhoneAccessIssue);
	if (accessIssue) return { issue: accessIssue, canBrowse: false };
	if (root === "")
		return { issue: tr("电脑已停止共享目录，请在电脑上重新授权。"), canBrowse: false };
	// A changed share allows browsing, but the previous selection cannot be submitted.
	return {
		issue: root !== expectedRoot ? tr("电脑已更换共享目录，请重新选择") : undefined,
		canBrowse: true,
	};
}

export function FolderPicker({ root, initialPath, project, close, choose }: Props) {
	const [openedRoot, setOpenedRoot] = useState(root);
	const share = useSharedFolder(root, openedRoot);
	const issue = project ? undefined : share.issue;
	const [parts, setParts] = useState(() => (initialPath ? initialPath.split("/") : []));
	const path = parts.join("/");
	const folders = useQuery({
		enabled: !issue,
		queryKey: ["folders", project?.id, root, path],
		queryFn: async ({ signal }) => {
			const query = new URLSearchParams({ path });
			if (!project) {
				query.set("expectedRoot", root);
				return api<string[]>("/projects/folders?" + query, undefined, signal);
			}
			query.set("project", project.id);
			const items = await api<Item[]>("/projects/tree?" + query, undefined, signal);
			return items.filter((item) => item.folder && !item.link).map((item) => item.name);
		},
	});
	if (issue) {
		return (
			<Sheet title={tr("选择目录")} close={close}>
				<Problem error={issue} />
				{share.canBrowse && (
					<footer>
						<button
							type="button"
							className="primary"
							onClick={() => {
								setParts([]);
								setOpenedRoot(root);
							}}
						>
							{tr("重新选择")}
						</button>
					</footer>
				)}
			</Sheet>
		);
	}
	const absolute = remotePath(root, path);
	const goUp = parts.length ? () => setParts(parts.slice(0, -1)) : undefined;
	return (
		<Sheet title={tr("选择目录")} close={close} onEscape={goUp}>
			<div className="phoneFolders">
				<div className="phoneFolderPath">
					<button
						className="icon"
						type="button"
						aria-label={tr("父目录")}
						disabled={!goUp}
						onClick={goUp}
					>
						<Icon name="chevron-left" />
					</button>
					<bdi dir="ltr">{absolute}</bdi>
				</div>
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
							<bdi>{name}</bdi>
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
