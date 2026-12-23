import {
  MERGE_CLOSE_DEDUPE_WINDOW_MS,
  MILESTONE_REPLACE_WINDOW_MS,
} from "../constants.ts";
import type { RawTimelineNode } from "../schemas.ts";
import type { IssueOrPrMetaUpdatedEvent, MetaDelta } from "../types.ts";

export interface SetMetaTimelineEvent {
  op: "add" | "remove";
  item: string | null;
  createdAt: string;
  actorLogin: string | null;
}

export interface SetMetaChange {
  occurredAt: string;
  delta: { op: "add" | "remove"; value: string };
  before: string[];
  after: string[];
}

export interface ReplaySetMetaChangesParams {
  currentItems: readonly string[];
  eventsSinceStart: readonly SetMetaTimelineEvent[];
  /** Optional target actor login (case-insensitive). Omit to include all actors. */
  targetUser?: string;
  startMs: number;
  endMs: number;
}

interface InternalSetMetaChange extends SetMetaChange {
  actor?: string;
}

function matchesActor(
  actorLogin: string | null | undefined,
  normalizedTarget: string | undefined,
): boolean {
  if (normalizedTarget === undefined) {
    return true;
  }
  return (
    actorLogin !== null &&
    actorLogin !== undefined &&
    actorLogin.toLowerCase() === normalizedTarget
  );
}

function replaySetMetaChangesInternal(
  params: ReplaySetMetaChangesParams,
): InternalSetMetaChange[] {
  const normalizedTarget = params.targetUser?.toLowerCase();

  const descEvents = params.eventsSinceStart
    .map((event, index) => ({ event, index, ts: Date.parse(event.createdAt) }))
    .sort((a, b) => b.ts - a.ts || b.index - a.index);

  const workingSet = new Set(params.currentItems);
  const matched: InternalSetMetaChange[] = [];

  for (const { event, ts } of descEvents) {
    if (!event.item) {
      continue;
    }

    let after: string[];
    let before: string[];

    if (event.op === "add") {
      // Ensure the added item is reflected in after even if silently removed later (e.g. reviewer submitted review)
      workingSet.add(event.item);
      after = [...workingSet].sort();
      workingSet.delete(event.item);
      before = [...workingSet].sort();
    } else {
      workingSet.delete(event.item);
      after = [...workingSet].sort();
      workingSet.add(event.item);
      before = [...workingSet].sort();
    }

    if (
      matchesActor(event.actorLogin, normalizedTarget) &&
      ts >= params.startMs &&
      ts <= params.endMs
    ) {
      matched.push({
        occurredAt: event.createdAt,
        ...(event.actorLogin ? { actor: event.actorLogin } : {}),
        delta: { op: event.op, value: event.item },
        before,
        after,
      });
    }
  }

  return matched.reverse();
}

/**
 * Reconstructs before/after set snapshots for labels, assignees, or reviewers
 * by replaying all timeline events from "now" backwards to startIso.
 */
export function replaySetMetaChanges(
  params: ReplaySetMetaChangesParams,
): SetMetaChange[] {
  return replaySetMetaChangesInternal(params).map(
    ({ occurredAt, delta, before, after }) => ({
      occurredAt,
      delta,
      before,
      after,
    }),
  );
}

interface RawMilestoneEvent {
  type: "add" | "remove";
  title: string;
  createdAt: string;
  actorLogin: string | null;
  ts: number;
  index: number;
}

interface NormalizedMilestoneChange {
  op: "add" | "remove" | "replace";
  from: string | null;
  to: string | null;
  createdAt: string;
  actorLogin: string | null;
  ts: number;
}

function replayMilestoneChanges(params: {
  currentMilestone: string | null;
  events: readonly RawMilestoneEvent[];
  targetUser?: string;
  startMs: number;
  endMs: number;
}): Array<{
  occurredAt: string;
  actor?: string;
  delta: MetaDelta;
  before: string | null;
  after: string | null;
}> {
  const normalizedTarget = params.targetUser?.toLowerCase();
  const ascEvents = [...params.events].sort(
    (a, b) => a.ts - b.ts || a.index - b.index,
  );

  // Merge GitHub's adjacent Demilestoned + Milestoned pair (<= 2s, same actor) into a single replace
  const merged: NormalizedMilestoneChange[] = [];
  for (let i = 0; i < ascEvents.length; i++) {
    const curr = ascEvents[i];
    if (!curr) {
      continue;
    }
    const next = ascEvents[i + 1];
    const sameActor =
      next !== undefined &&
      curr.actorLogin !== null &&
      next.actorLogin !== null &&
      curr.actorLogin.toLowerCase() === next.actorLogin.toLowerCase();
    const withinWindow =
      next !== undefined &&
      Math.abs(next.ts - curr.ts) <= MILESTONE_REPLACE_WINDOW_MS;

    if (
      next !== undefined &&
      sameActor &&
      withinWindow &&
      curr.title !== next.title &&
      ((curr.type === "remove" && next.type === "add") ||
        (curr.type === "add" && next.type === "remove" && curr.ts === next.ts))
    ) {
      const fromTitle = curr.type === "remove" ? curr.title : next.title;
      const toTitle = curr.type === "add" ? curr.title : next.title;
      merged.push({
        op: "replace",
        from: fromTitle,
        to: toTitle,
        createdAt: next.createdAt,
        actorLogin: curr.actorLogin,
        ts: next.ts,
      });
      i += 1;
      continue;
    }

    if (curr.type === "add") {
      merged.push({
        op: "add",
        from: null,
        to: curr.title,
        createdAt: curr.createdAt,
        actorLogin: curr.actorLogin,
        ts: curr.ts,
      });
    } else {
      merged.push({
        op: "remove",
        from: curr.title,
        to: null,
        createdAt: curr.createdAt,
        actorLogin: curr.actorLogin,
        ts: curr.ts,
      });
    }
  }

  let workingMilestone = params.currentMilestone;
  const matched: Array<{
    occurredAt: string;
    actor?: string;
    delta: MetaDelta;
    before: string | null;
    after: string | null;
  }> = [];

  for (let i = merged.length - 1; i >= 0; i--) {
    const change = merged[i];
    if (!change) {
      continue;
    }

    let before: string | null;
    let after: string | null;
    let delta: MetaDelta;

    if (change.op === "replace") {
      after = change.to;
      before = change.from;
      workingMilestone = before;
      delta = { op: "replace", value: change.to ?? "" };
    } else if (change.op === "add") {
      after = change.to;
      before = workingMilestone === change.to ? null : workingMilestone;
      workingMilestone = before;
      delta = { op: "add", value: change.to ?? "" };
    } else {
      after = null;
      before = change.from;
      workingMilestone = before;
      delta = { op: "remove", value: change.from ?? "" };
    }

    if (
      matchesActor(change.actorLogin, normalizedTarget) &&
      change.ts >= params.startMs &&
      change.ts <= params.endMs
    ) {
      matched.push({
        occurredAt: change.createdAt,
        ...(change.actorLogin ? { actor: change.actorLogin } : {}),
        delta,
        before,
        after,
      });
    }
  }

  return matched.reverse();
}

function getReviewerIdentifier(
  reviewer: { login?: string; slug?: string } | null | undefined,
): string | null {
  if (!reviewer) {
    return null;
  }
  return reviewer.login ?? reviewer.slug ?? null;
}

export interface ExtractMetaUpdatesParams {
  kind: "issue_meta_updated" | "pr_meta_updated";
  repo: string;
  number: number;
  title: string;
  url: string;
  currentLabels: readonly string[];
  currentAssignees: readonly string[];
  currentReviewers?: readonly string[];
  currentMilestone: string | null;
  timelineNodes: readonly RawTimelineNode[];
  /** Optional target actor login (case-insensitive). Omit to include all actors. */
  targetUser?: string;
  startMs: number;
  endMs: number;
}

export function extractMetaUpdates(
  params: ExtractMetaUpdatesParams,
): IssueOrPrMetaUpdatedEvent[] {
  const normalizedTarget = params.targetUser?.toLowerCase();
  const events: IssueOrPrMetaUpdatedEvent[] = [];

  const labelEvents: SetMetaTimelineEvent[] = [];
  const assigneeEvents: SetMetaTimelineEvent[] = [];
  const reviewerEvents: SetMetaTimelineEvent[] = [];
  const milestoneEvents: RawMilestoneEvent[] = [];
  const mergedMarkers: Array<{ ts: number; actor: string }> = [];

  for (const node of params.timelineNodes) {
    if (
      node.__typename === "MergedEvent" &&
      node.createdAt &&
      node.actor?.login
    ) {
      mergedMarkers.push({
        ts: Date.parse(node.createdAt),
        actor: node.actor.login.toLowerCase(),
      });
    }
  }

  const base = {
    kind: params.kind,
    repo: params.repo,
    number: params.number,
    title: params.title,
    url: params.url,
  } as const;

  const isMatchedDirectEvent = (
    createdAt: string | undefined,
    actorLogin: string | null,
  ): boolean => {
    if (!createdAt) {
      return false;
    }
    const ts = Date.parse(createdAt);
    return (
      matchesActor(actorLogin, normalizedTarget) &&
      ts >= params.startMs &&
      ts <= params.endMs
    );
  };

  params.timelineNodes.forEach((node, index) => {
    const createdAt = node.createdAt;
    const actorLogin = node.actor?.login ?? null;
    if (!createdAt) {
      return;
    }

    const actorField = actorLogin ? { actor: actorLogin } : {};

    switch (node.__typename) {
      // Category A: native before/after fields
      case "RenamedTitleEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        const currentTitle = node.currentTitle ?? "";
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "title",
          delta: { op: "replace", value: currentTitle },
          before: node.previousTitle ?? null,
          after: currentTitle,
        });
        return;
      }

      case "BaseRefChangedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        const currentRef = node.currentRefName ?? "";
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "baseRef",
          delta: { op: "replace", value: currentRef },
          before: node.previousRefName ?? null,
          after: currentRef,
        });
        return;
      }

      case "ProjectV2ItemStatusChangedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        const before = node.previousStatus ?? null;
        const after = node.status ?? null;
        let delta: MetaDelta | undefined;
        if (before === null && after !== null) {
          delta = { op: "add", value: after };
        } else if (before !== null && after === null) {
          delta = { op: "remove", value: before };
        } else if (after !== null) {
          delta = { op: "replace", value: after };
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "projectStatus",
          ...(delta ? { delta } : {}),
          before,
          after,
        });
        return;
      }

      // Category B: binary / deterministic state machine flips
      case "ClosedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        const ts = Date.parse(createdAt);
        const actorLower = actorLogin?.toLowerCase();
        // Avoid duplicating a ClosedEvent emitted alongside a PR MergedEvent
        const pairedWithMerge =
          params.kind === "pr_meta_updated" &&
          actorLower !== undefined &&
          mergedMarkers.some(
            (m) =>
              m.actor === actorLower &&
              Math.abs(m.ts - ts) <= MERGE_CLOSE_DEDUPE_WINDOW_MS,
          );
        if (pairedWithMerge) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "state",
          delta: { op: "replace", value: "CLOSED" },
          before: "OPEN",
          after: "CLOSED",
        });
        return;
      }

      case "ReopenedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "state",
          delta: { op: "replace", value: "OPEN" },
          before: "CLOSED",
          after: "OPEN",
        });
        return;
      }

      case "MergedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "state",
          delta: { op: "replace", value: "MERGED" },
          before: "OPEN",
          after: "MERGED",
        });
        return;
      }

      case "ConvertToDraftEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "isDraft",
          before: false,
          after: true,
        });
        return;
      }

      case "ReadyForReviewEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "isDraft",
          before: true,
          after: false,
        });
        return;
      }

      case "LockedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "locked",
          before: false,
          after: true,
        });
        return;
      }

      case "UnlockedEvent": {
        if (!isMatchedDirectEvent(createdAt, actorLogin)) {
          return;
        }
        events.push({
          ...base,
          ...actorField,
          occurredAt: createdAt,
          field: "locked",
          before: true,
          after: false,
        });
        return;
      }

      // Category C: collect all events since startIso for reverse replay
      case "LabeledEvent":
        labelEvents.push({
          op: "add",
          item: node.label?.name ?? null,
          createdAt,
          actorLogin,
        });
        return;

      case "UnlabeledEvent":
        labelEvents.push({
          op: "remove",
          item: node.label?.name ?? null,
          createdAt,
          actorLogin,
        });
        return;

      case "AssignedEvent":
        assigneeEvents.push({
          op: "add",
          item: node.assignee?.login ?? null,
          createdAt,
          actorLogin,
        });
        return;

      case "UnassignedEvent":
        assigneeEvents.push({
          op: "remove",
          item: node.assignee?.login ?? null,
          createdAt,
          actorLogin,
        });
        return;

      case "ReviewRequestedEvent":
        reviewerEvents.push({
          op: "add",
          item: getReviewerIdentifier(node.requestedReviewer),
          createdAt,
          actorLogin,
        });
        return;

      case "ReviewRequestRemovedEvent":
        reviewerEvents.push({
          op: "remove",
          item: getReviewerIdentifier(node.requestedReviewer),
          createdAt,
          actorLogin,
        });
        return;

      case "MilestonedEvent":
        if (node.milestoneTitle) {
          milestoneEvents.push({
            type: "add",
            title: node.milestoneTitle,
            createdAt,
            actorLogin,
            ts: Date.parse(createdAt),
            index,
          });
        }
        return;

      case "DemilestonedEvent":
        if (node.milestoneTitle) {
          milestoneEvents.push({
            type: "remove",
            title: node.milestoneTitle,
            createdAt,
            actorLogin,
            ts: Date.parse(createdAt),
            index,
          });
        }
        return;

      default:
        return;
    }
  });

  const targetUserProp =
    params.targetUser !== undefined ? { targetUser: params.targetUser } : {};

  for (const change of replaySetMetaChangesInternal({
    currentItems: params.currentLabels,
    eventsSinceStart: labelEvents,
    ...targetUserProp,
    startMs: params.startMs,
    endMs: params.endMs,
  })) {
    events.push({
      ...base,
      ...(change.actor ? { actor: change.actor } : {}),
      occurredAt: change.occurredAt,
      field: "labels",
      delta: change.delta,
      before: change.before,
      after: change.after,
    });
  }

  for (const change of replaySetMetaChangesInternal({
    currentItems: params.currentAssignees,
    eventsSinceStart: assigneeEvents,
    ...targetUserProp,
    startMs: params.startMs,
    endMs: params.endMs,
  })) {
    events.push({
      ...base,
      ...(change.actor ? { actor: change.actor } : {}),
      occurredAt: change.occurredAt,
      field: "assignees",
      delta: change.delta,
      before: change.before,
      after: change.after,
    });
  }

  if (params.currentReviewers !== undefined) {
    for (const change of replaySetMetaChangesInternal({
      currentItems: params.currentReviewers,
      eventsSinceStart: reviewerEvents,
      ...targetUserProp,
      startMs: params.startMs,
      endMs: params.endMs,
    })) {
      events.push({
        ...base,
        ...(change.actor ? { actor: change.actor } : {}),
        occurredAt: change.occurredAt,
        field: "reviewers",
        delta: change.delta,
        before: change.before,
        after: change.after,
      });
    }
  }

  for (const change of replayMilestoneChanges({
    currentMilestone: params.currentMilestone,
    events: milestoneEvents,
    ...targetUserProp,
    startMs: params.startMs,
    endMs: params.endMs,
  })) {
    events.push({
      ...base,
      ...(change.actor ? { actor: change.actor } : {}),
      occurredAt: change.occurredAt,
      field: "milestone",
      delta: change.delta,
      before: change.before,
      after: change.after,
    });
  }

  return events;
}
