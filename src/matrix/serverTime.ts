const DEFAULT_TIME_ZONE = "UTC";

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Time zone for human-facing dates (media folders and naive date boundaries).
 * MEDIA_TZ if set, otherwise UTC (Matrix server time base).
 */
export function getDateTimezone(): string {
  const timeZone = (process.env.MEDIA_TZ || "").trim();
  if (!timeZone) {
    return DEFAULT_TIME_ZONE;
  }
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
}

/**
 * Formats the date part (YYYY-MM-DD) of an instant in the given time zone
 * (UTC by default, i.e. Matrix server time)
 */
export function formatDateFolder(
  date: Date,
  timeZone: string = getDateTimezone()
): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const HAS_TIME_ZONE_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function parseNaiveAsUtc(raw: string): number {
  const normalized = raw.replace(" ", "T");
  if (DATE_ONLY.test(normalized)) {
    return Date.parse(`${normalized}T00:00:00Z`);
  }
  return Date.parse(`${normalized}Z`);
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value || "0");
  const zonedAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  return zonedAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * Parses a date boundary into UTC epoch milliseconds (the Matrix server time base):
 * - values with an explicit offset/Z are converted as-is;
 * - naive values are interpreted in MEDIA_TZ when set, otherwise in UTC;
 * - date-only values (YYYY-MM-DD) are treated as UTC midnight.
 */
export function parseDateBoundary(value: string): number {
  const raw = (value || "").trim();
  if (!raw) {
    throw new Error("Date value is required");
  }

  if (HAS_TIME_ZONE_SUFFIX.test(raw)) {
    const timestamp = Date.parse(raw);
    if (Number.isNaN(timestamp)) {
      throw new Error(`Invalid date: ${value}`);
    }
    return timestamp;
  }

  const naiveAsUtc = parseNaiveAsUtc(raw);
  if (Number.isNaN(naiveAsUtc)) {
    throw new Error(`Invalid date: ${value}`);
  }

  const timeZone = (process.env.MEDIA_TZ || "").trim();
  if (!timeZone || !isValidTimeZone(timeZone)) {
    return naiveAsUtc;
  }
  return naiveAsUtc - getTimeZoneOffsetMs(new Date(naiveAsUtc), timeZone);
}
