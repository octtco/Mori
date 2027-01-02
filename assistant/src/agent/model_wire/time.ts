export interface LocalTimeAnchor {
  nowIso: string;
  today: string;
  localTime: string;
  weekday: string;
  weekdayEn: string;
  utcOffset: string;
  timeZone: string;
}

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const weekdaysEn = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function localTimeParts(isoOrDate: string | Date | null | undefined) {
  const date = isoOrDate instanceof Date
    ? isoOrDate
    : typeof isoOrDate === "string" && isoOrDate.trim()
      ? new Date(isoOrDate)
      : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const min = pad(date.getMinutes());
  const sec = pad(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return { today: `${year}-${month}-${day}`, localTime: `${hour}:${min}`, sec, utcOffset: tz, dayIndex: date.getDay() };
}

export function formatLocalTimestamp(
  isoOrDate: string | Date | null | undefined,
  options: { includeSeconds?: boolean } = {},
): string {
  const parts = localTimeParts(isoOrDate);
  if (!parts) return "unknown-time";
  const { today, localTime, sec, utcOffset } = parts;
  return `${today} ${localTime}${options.includeSeconds ? ":" + sec : ""} ${utcOffset}`;
}

export function getLocalTimeAnchor(isoOrDate: string | Date | null = new Date()): LocalTimeAnchor {
  const parts = localTimeParts(isoOrDate);
  if (!parts) {
    return {
      nowIso: "unknown-time", today: "unknown-time", localTime: "unknown-time", weekday: "unknown-time",
      weekdayEn: "unknown-time", utcOffset: "unknown-time", timeZone: "unknown-time",
    };
  }
  const { today, localTime, sec, utcOffset, dayIndex } = parts;
  return {
    nowIso: `${today}T${localTime}:${sec}${utcOffset}`,
    today, localTime, weekday: weekdays[dayIndex]!, weekdayEn: weekdaysEn[dayIndex]!, utcOffset,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || utcOffset,
  };
}

export function formatLocalTimeAnchor(isoOrDate?: string | Date | null): string {
  const { today, localTime, weekday, utcOffset, timeZone } = getLocalTimeAnchor(isoOrDate);
  if (today === "unknown-time") return today;
  const zone = timeZone === utcOffset ? "" : ` (${timeZone})`;
  return `${today}（${weekday}）${localTime} ${utcOffset}${zone}`;
}
