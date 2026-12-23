import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { REDACTED_EDIT_PLACEHOLDER } from "../constants.ts";
import { resolveBodyAndDiffs } from "./text-diff.ts";

describe("resolveBodyAndDiffs", () => {
  const startMs = Date.parse("2026-12-21T16:00:00.000Z");
  const endMs = Date.parse("2026-12-22T15:59:59.999Z");

  it("restores initialBody from v0 and computes diffs only for targetUser edits within window", () => {
    const result = resolveBodyAndDiffs({
      label: "zsqk/gh-activity#10",
      currentBody: "v3 body edited tomorrow",
      createdAt: "2026-12-22T01:00:00.000Z",
      includesCreatedEdit: true,
      rawEdits: [
        // Deliberately unsorted to verify chronological sorting
        {
          editedAt: "2026-12-23T02:00:00.000Z",
          deletedAt: null,
          diff: "v3 body edited tomorrow",
          editor: { login: "alice" },
        },
        {
          editedAt: "2026-12-22T01:00:00.000Z",
          deletedAt: null,
          diff: "v0 initial draft\nline 2",
          editor: { login: "alice" },
        },
        {
          editedAt: "2026-12-22T03:00:00.000Z",
          deletedAt: null,
          diff: "v1 alice update\nline 2",
          editor: { login: "Alice" },
        },
        {
          editedAt: "2026-12-22T05:00:00.000Z",
          deletedAt: null,
          diff: "v2 bob update\nline 2",
          editor: { login: "bob" },
        },
      ],
      targetUser: "alice",
      startMs,
      endMs,
    });

    assert.equal(result.initialBody, "v0 initial draft\nline 2");
    assert.equal(result.diffs.length, 1);
    assert.equal(result.diffs[0]?.occurredAt, "2026-12-22T03:00:00.000Z");
    assert.match(result.diffs[0]?.diff ?? "", /-v0 initial draft/);
    assert.match(result.diffs[0]?.diff ?? "", /\+v1 alice update/);
  });

  it("uses redacted placeholder when an edit snapshot was deleted", () => {
    const result = resolveBodyAndDiffs({
      label: "zsqk/gh-activity#11",
      currentBody: "cleaned text",
      createdAt: "2026-12-22T01:00:00.000Z",
      includesCreatedEdit: true,
      rawEdits: [
        {
          editedAt: "2026-12-22T01:00:00.000Z",
          deletedAt: "2026-12-22T01:05:00.000Z",
          diff: null,
          editor: { login: "alice" },
        },
        {
          editedAt: "2026-12-22T02:00:00.000Z",
          deletedAt: null,
          diff: "cleaned text",
          editor: { login: "alice" },
        },
      ],
      targetUser: "alice",
      startMs,
      endMs,
    });

    assert.equal(result.initialBody, REDACTED_EDIT_PLACEHOLDER);
    assert.equal(result.diffs.length, 1);
    assert.match(result.diffs[0]?.diff ?? "", /-\[redacted\]/);
    assert.match(result.diffs[0]?.diff ?? "", /\+cleaned text/);
  });
});
