export function readAppsDir(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.ALCOR_APPS_DIR?.trim() || env.MORI_APPS_DIR?.trim();
}
