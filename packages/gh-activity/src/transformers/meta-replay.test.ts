import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractMetaUpdates, replaySetMetaChanges } from "./meta-replay.ts";

describe("meta-replay", () => {
  const startMs = Date.parse("2026-12-21T16:00:00.000Z");
  const endMs = Date.parse("2026-12-22T15:59:59.999Z");

  it("reverse-replays label sets across multiple actors and post-window mutations", () => {
    // Current state at query time (2026-12-23): ["enhancement", "triaged"]
    // Timeline since startIso:
    //   2026-12-22T02:00Z alice adds "bug"
    //   2026-12-22T04:00Z bob adds "triaged"
    //   2026-12-22T06:00Z alice removes "wontfix"
    //   2026-12-23T01:00Z carol removes "bug" (after target day window!)
    const changes = replaySetMetaChanges({
      currentItems: ["enhancement", "triaged"],
      eventsSinceStart: [
        {
          op: "add",
          item: "bug",
          createdAt: "2026-12-22T02:00:00.000Z",
          actorLogin: "alice",
        },
        {
          op: "add",
          item: "triaged",
          createdAt: "2026-12-22T04:00:00.000Z",
          actorLogin: "bob",
        },
        {
          op: "remove",
          item: "wontfix",
          createdAt: "2026-12-22T06:00:00.000Z",
          actorLogin: "alice",
        },
        {
          op: "remove",
          item: "bug",
          createdAt: "2026-12-23T01:00:00.000Z",
          actorLogin: "carol",
        },
      ],
      targetUser: "alice",
      startMs,
      endMs,
    });

    assert.deepEqual(changes, [
      {
        occurredAt: "2026-12-22T02:00:00.000Z",
        delta: { op: "add", value: "bug" },
        before: ["enhancement", "wontfix"],
        after: ["bug", "enhancement", "wontfix"],
      },
      {
        occurredAt: "2026-12-22T06:00:00.000Z",
        delta: { op: "remove", value: "wontfix" },
        before: ["bug", "enhancement", "triaged", "wontfix"],
        after: ["bug", "enhancement", "triaged"],
      },
    ]);
  });

  it("handles reviewer requests even when the reviewer later submitted a review (silent removal)", () => {
    const changes = replaySetMetaChanges({
      currentItems: [],
      eventsSinceStart: [
        {
          op: "add",
          item: "bob",
          createdAt: "2026-12-22T03:00:00.000Z",
          actorLogin: "alice",
        },
      ],
      targetUser: "alice",
      startMs,
      endMs,
    });

    assert.deepEqual(changes, [
      {
        occurredAt: "2026-12-22T03:00:00.000Z",
        delta: { op: "add", value: "bob" },
        before: [],
        after: ["bob"],
      },
    ]);
  });

  it("extracts category A/B/C metadata updates, merges milestone replacement, and dedupes merge+close", () => {
    const events = extractMetaUpdates({
      kind: "pr_meta_updated",
      repo: "zsqk/gh-activity",
      number: 42,
      title: "New PR Title",
      url: "https://github.com/zsqk/gh-activity/pull/42",
      currentLabels: ["backend"],
      currentAssignees: ["alice"],
      currentReviewers: ["team-core"],
      currentMilestone: "v2.0",
      targetUser: "alice",
      startMs,
      endMs,
      timelineNodes: [
        {
          __typename: "RenamedTitleEvent",
          createdAt: "2026-12-22T01:00:00.000Z",
          actor: { login: "alice" },
          previousTitle: "Old PR Title",
          currentTitle: "New PR Title",
        },
        {
          __typename: "BaseRefChangedEvent",
          createdAt: "2026-12-22T02:00:00.000Z",
          actor: { login: "alice" },
          previousRefName: "develop",
          currentRefName: "main",
        },
        {
          __typename: "ReadyForReviewEvent",
          createdAt: "2026-12-22T03:00:00.000Z",
          actor: { login: "alice" },
        },
        {
          __typename: "DemilestonedEvent",
          createdAt: "2026-12-22T04:00:00.000Z",
          actor: { login: "alice" },
          milestoneTitle: "v1.0",
        },
        {
          __typename: "MilestonedEvent",
          createdAt: "2026-12-22T04:00:01.000Z",
          actor: { login: "alice" },
          milestoneTitle: "v2.0",
        },
        {
          __typename: "ProjectV2ItemStatusChangedEvent",
          createdAt: "2026-12-22T05:00:00.000Z",
          actor: { login: "alice" },
          previousStatus: "In Progress",
          status: "Done",
        },
        {
          __typename: "MergedEvent",
          createdAt: "2026-12-22T06:00:00.000Z",
          actor: { login: "alice" },
          mergeRefName: "main",
        },
        {
          __typename: "ClosedEvent",
          createdAt: "2026-12-22T06:00:00.000Z",
          actor: { login: "alice" },
        },
      ],
    });

    const byField = new Map(events.map((e) => [e.field, e]));
    assert.equal(events.length, 6);
    assert.equal(byField.get("title")?.before, "Old PR Title");
    assert.equal(byField.get("title")?.after, "New PR Title");
    assert.equal(byField.get("baseRef")?.before, "develop");
    assert.equal(byField.get("baseRef")?.after, "main");
    assert.equal(byField.get("isDraft")?.before, true);
    assert.equal(byField.get("isDraft")?.after, false);
    assert.equal(byField.get("milestone")?.before, "v1.0");
    assert.equal(byField.get("milestone")?.after, "v2.0");
    assert.deepEqual(byField.get("milestone")?.delta, {
      op: "replace",
      value: "v2.0",
    });
    assert.equal(byField.get("projectStatus")?.before, "In Progress");
    assert.equal(byField.get("projectStatus")?.after, "Done");
    assert.equal(byField.get("state")?.before, "OPEN");
    assert.equal(byField.get("state")?.after, "MERGED");
  });
});
