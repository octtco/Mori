export function formatLocalTimestamp(
  isoOrDate: string | Date | null | undefined,
  options: { includeSeconds?: boolean } = {},
): string {
  const date = isoOrDate instanceof Date
    ? isoOrDate
    : typeof isoOrDate === "string" && isoOrDate.trim()
      ? new Date(isoOrDate)
      : null;
  if (!date || !Number.isFinite(date.getTime())) return "unknown-time";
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
  return options.includeSeconds
    ? `${year}-${month}-${day} ${hour}:${min}:${sec} ${tz}`
    : `${year}-${month}-${day} ${hour}:${min} ${tz}`;
}
