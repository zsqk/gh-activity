import { DEFAULT_TIME_ZONE } from "./constants.ts";
import { ValidationError } from "./errors.ts";
import type { DayWindow, TimeWindow } from "./types.ts";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseCalendarDate(date: string): {
  year: number;
  month: number;
  day: number;
} {
  const match = DATE_PATTERN.exec(date);
  if (!match) {
    throw new ValidationError(`Invalid date "${date}": expected YYYY-MM-DD`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // Verify calendar validity (reject e.g. 2026-02-30)
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new ValidationError(`Invalid calendar date "${date}"`);
  }

  return { year, month, day };
}

function createFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch (error) {
    throw new ValidationError(`Invalid IANA timeZone "${timeZone}"`, {
      cause: error,
    });
  }
}

function getTimeZoneOffsetMs(
  utcMs: number,
  formatter: Intl.DateTimeFormat,
): number {
  const wholeSecondsMs = Math.floor(utcMs / 1000) * 1000;
  const parts = formatter.formatToParts(new Date(wholeSecondsMs));

  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }

  // Some ICU builds return 24 for midnight even under h23
  const normalizedHour = hour === 24 ? 0 : hour;
  const zonedAsUtcMs = Date.UTC(
    year,
    month - 1,
    day,
    normalizedHour,
    minute,
    second,
  );
  return zonedAsUtcMs - wholeSecondsMs;
}

function localMidnightToUtcMs(
  year: number,
  month: number,
  day: number,
  formatter: Intl.DateTimeFormat,
): number {
  const utcGuess = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const firstOffset = getTimeZoneOffsetMs(utcGuess, formatter);
  const candidate = utcGuess - firstOffset;

  // Re-evaluate offset at candidate instant to stay exact across DST transitions
  const refinedOffset = getTimeZoneOffsetMs(candidate, formatter);
  return utcGuess - refinedOffset;
}

export function resolveDayWindow(
  date: string,
  timeZone: string = DEFAULT_TIME_ZONE,
): DayWindow {
  const { year, month, day } = parseCalendarDate(date);
  const formatter = createFormatter(timeZone);

  const startMs = localMidnightToUtcMs(year, month, day, formatter);

  const nextCalendarDay = new Date(Date.UTC(year, month - 1, day + 1));
  const nextStartMs = localMidnightToUtcMs(
    nextCalendarDay.getUTCFullYear(),
    nextCalendarDay.getUTCMonth() + 1,
    nextCalendarDay.getUTCDate(),
    formatter,
  );
  const endMs = nextStartMs - 1;

  return {
    date,
    timeZone,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startMs,
    endMs,
  };
}

function parseTimestamp(value: string | Date, fieldName: string): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new ValidationError(
      `Invalid ${fieldName} timestamp "${String(value)}": expected ISO 8601 string or valid Date`,
    );
  }
  return ms;
}

export function resolveTimeWindow(params: {
  since: string | Date;
  until?: string | Date;
  nowMs?: number;
}): TimeWindow {
  const startMs = parseTimestamp(params.since, "since");
  const endMs =
    params.until !== undefined
      ? parseTimestamp(params.until, "until")
      : (params.nowMs ?? Date.now());

  if (startMs > endMs) {
    throw new ValidationError(
      `Invalid time window: since (${new Date(startMs).toISOString()}) must be <= until (${new Date(endMs).toISOString()})`,
    );
  }

  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startMs,
    endMs,
  };
}
