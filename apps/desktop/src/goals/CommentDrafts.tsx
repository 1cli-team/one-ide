import { createContext, useContext, useState, type ReactNode } from "react";
import type { OkrTarget } from "../api";
import type { DraftAttachment } from "./attachments";

export type CommentDraft = {
	body: string;
	files: DraftAttachment[];
	okrTarget?: OkrTarget;
	detachedFrom?: OkrTarget;
};

function useDraftState() {
	return useState<Record<string, CommentDraft>>({});
}

const Drafts = createContext<ReturnType<typeof useDraftState> | null>(null);

// Scope drafts to the open goal, including while reading a source turn.
export function CommentDrafts({ children }: { children: ReactNode }) {
	const state = useDraftState();
	return <Drafts value={state}>{children}</Drafts>;
}

export function useCommentDrafts() {
	const state = useContext(Drafts);
	if (!state) throw Error("Missing CommentDrafts");
	return state;
}
