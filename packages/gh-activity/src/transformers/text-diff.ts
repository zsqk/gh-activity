import { createPatch } from "diff";
import { DIFF_CONTEXT_LINES, REDACTED_EDIT_PLACEHOLDER } from "../constants.ts";
import type { RawEditNode } from "../schemas.ts";

export interface ResolvedBodyDiff {
  occurredAt: string;
  actor?: string;
  diff: string;
}

export interface ResolveBodyAndDiffsParams {
  label: string;
  currentBody: string;
  createdAt: string;
  includesCreatedEdit: boolean;
  rawEdits: readonly RawEditNode[];
  /** Optional target actor login (case-insensitive). Omit to include all actors. */
  targetUser?: string;
  startMs: number;
  endMs: number;
}

export interface ResolveBodyAndDiffsResult {
  initialBody: string;
  diffs: ResolvedBodyDiff[];
}

function resolveSnapshotText(edit: RawEditNode, fallback: string): string {
  if (edit.deletedAt !== null) {
    return REDACTED_EDIT_PLACEHOLDER;
  }
  return edit.diff ?? fallback;
}

/**
 * Restores the original creation body (initialBody) and computes standard
 * Unified Diff patches for edits within [startMs, endMs] (optionally filtered by targetUser).
 */
export function resolveBodyAndDiffs(
  params: ResolveBodyAndDiffsParams,
): ResolveBodyAndDiffsResult {
  const normalizedTarget = params.targetUser?.toLowerCase();

  // Preserve relative order on equal timestamps for deterministic snapshot chaining
  const edits = params.rawEdits
    .map((edit, index) => ({ edit, index, ts: Date.parse(edit.editedAt) }))
    .sort((a, b) => a.ts - b.ts || a.index - b.index)
    .map((entry) => entry.edit);

  let initialBody = params.currentBody;
  if (edits.length > 0 && params.includesCreatedEdit) {
    const firstEdit = edits[0];
    if (firstEdit) {
      initialBody = resolveSnapshotText(firstEdit, params.currentBody);
    }
  }

  const diffs: ResolvedBodyDiff[] = [];
  const startIdx = params.includesCreatedEdit ? 1 : 0;

  for (let i = startIdx; i < edits.length; i++) {
    const curr = edits[i];
    if (!curr) {
      continue;
    }

    const editorLogin = curr.editor?.login;
    const ts = Date.parse(curr.editedAt);
    if (
      (normalizedTarget !== undefined &&
        editorLogin?.toLowerCase() !== normalizedTarget) ||
      ts < params.startMs ||
      ts > params.endMs
    ) {
      continue;
    }

    const prevEdit = i > 0 ? edits[i - 1] : undefined;
    const prevText = prevEdit ? resolveSnapshotText(prevEdit, "") : "";
    const currText = resolveSnapshotText(curr, "");
    const oldHeader = prevEdit ? prevEdit.editedAt : params.createdAt;

    const patch = createPatch(
      params.label,
      prevText,
      currText,
      oldHeader,
      curr.editedAt,
      { context: DIFF_CONTEXT_LINES },
    );

    diffs.push({
      occurredAt: curr.editedAt,
      ...(editorLogin ? { actor: editorLogin } : {}),
      diff: patch,
    });
  }

  return { initialBody, diffs };
}
