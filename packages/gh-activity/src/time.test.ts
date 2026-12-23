import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ValidationError } from "./errors.ts";
import { resolveDayWindow, resolveTimeWindow } from "./time.ts";

describe("resolveDayWindow", () => {
  it("converts Asia/Singapore natural day to exact UTC boundaries", () => {
    const window = resolveDayWindow("2026-12-22", "Asia/Singapore");
    assert.equal(window.date, "2026-12-22");
    assert.equal(window.timeZone, "Asia/Singapore");
    assert.equal(window.startIso, "2026-12-21T16:00:00.000Z");
    assert.equal(window.endIso, "2026-12-22T15:59:59.999Z");
    assert.equal(window.endMs - window.startMs + 1, 24 * 60 * 60 * 1000);
  });

  it("handles UTC natural day boundaries", () => {
    const window = resolveDayWindow("2026-12-22", "UTC");
    assert.equal(window.startIso, "2026-12-22T00:00:00.000Z");
    assert.equal(window.endIso, "2026-12-22T23:59:59.999Z");
  });

  it("handles DST spring-forward (23h) and fall-back (25h) days in America/New_York", () => {
    const spring = resolveDayWindow("2026-03-08", "America/New_York");
    assert.equal(spring.startIso, "2026-03-08T05:00:00.000Z");
    assert.equal(spring.endIso, "2026-03-09T03:59:59.999Z");
    assert.equal(spring.endMs - spring.startMs + 1, 23 * 60 * 60 * 1000);

    const fall = resolveDayWindow("2026-11-01", "America/New_York");
    assert.equal(fall.startIso, "2026-11-01T04:00:00.000Z");
    assert.equal(fall.endIso, "2026-11-02T04:59:59.999Z");
    assert.equal(fall.endMs - fall.startMs + 1, 25 * 60 * 60 * 1000);
  });

  it("rejects malformed or non-existent calendar dates and invalid timezones", () => {
    assert.throws(() => resolveDayWindow("2026/12/22"), ValidationError);
    assert.throws(() => resolveDayWindow("2026-02-30"), ValidationError);
    assert.throws(
      () => resolveDayWindow("2026-12-22", "Mars/Phobos"),
      ValidationError,
    );
  });
});

describe("resolveTimeWindow", () => {
  it("parses ISO strings and Date objects and defaults until to nowMs", () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const w1 = resolveTimeWindow({
      since: "2026-12-22T00:00:00Z",
      nowMs,
    });
    assert.equal(w1.startIso, "2026-12-22T00:00:00.000Z");
    assert.equal(w1.endIso, "2026-12-22T12:00:00.000Z");
    assert.equal(w1.endMs, nowMs);

    const w2 = resolveTimeWindow({
      since: new Date("2026-12-21T00:00:00.000Z"),
      until: new Date("2026-12-21T06:00:00.000Z"),
    });
    assert.equal(w2.startIso, "2026-12-21T00:00:00.000Z");
    assert.equal(w2.endIso, "2026-12-21T06:00:00.000Z");
  });

  it("rejects invalid timestamps and reversed windows", () => {
    assert.throws(
      () => resolveTimeWindow({ since: "not-a-date" }),
      ValidationError,
    );
    assert.throws(
      () =>
        resolveTimeWindow({
          since: "2026-12-22T12:00:00.000Z",
          until: "2026-12-22T10:00:00.000Z",
        }),
      ValidationError,
    );
  });
});
