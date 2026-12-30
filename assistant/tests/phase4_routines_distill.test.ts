import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeNextRuns } from "../src/agent/execution/routines.ts";
import { handleApiRequest } from "../src/agent/server/routes.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";

test("daily and weekly use local calendar dates and exclude the current slot", () => {
  const from = new Date(2026, 11, 31, 8, 30);
  const clock = (day: number) => new Date(2027, 0, day, 8, 30).toISOString();
  expect(computeNextRuns({ kind: "daily", time: "08:30" }, from)).toEqual([1, 2, 3].map(clock));
  expect(computeNextRuns({ kind: "weekly", weekday: from.getDay(), time: "08:30" }, from))
    .toEqual([7, 14, 21].map(clock));
  expect(computeNextRuns({ kind: "daily", time: "08:30" }, new Date(+from - 1), 1)).toEqual([from.toISOString()]);
});

test("interval preserves elapsed minutes over midnight", () => {
  const from = new Date(2026, 11, 31, 23, 55);
  expect(computeNextRuns({ kind: "interval", everyMinutes: 15 }, from))
    .toEqual([15, 30, 45].map((min) => new Date(+from + min * 60_000).toISOString()));
});

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase4-"));
  const app = bootstrapAssistant({ ...loadConfig([], {}), dataDir, providerMode: "mock" }, {
    disableHttpServer: true, disableBackgroundTimers: true, env: { ASSISTANT_PIM_BACKEND: "memory" },
    secretStore: new LocalFileSecretStore(dataDir),
  });
  const unused = (): never => { throw new Error("Unexpected credentials access"); };
  const request = (resource: string, body?: object) => {
    const url = new URL(resource, "http://phase4.test");
    return handleApiRequest(new Request(url, { method: body ? "POST" : "GET", body: JSON.stringify(body) }), url, {
      ...app, startedAt: new Date().toISOString(), getConnectionSettings: unused,
      updateConnectionSettings: unused, clearConnectionSecret: unused,
    });
  };
  return {
    app, request,
    close() {
      app.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("GET /api/routines adds read-only previews and preserves stored fields", async () => {
  const { app, request, close } = fixture();
  try {
    const record = app.routines.createRoutine({
      title: "Preview", goal: "Check", enabled: true, schedule: { kind: "daily", time: "08:30" },
    });
    const response = await request("/api/routines");
    expect(response.status).toBe(200);
    const { routines, serverTimeZone } = await response.json();
    expect(serverTimeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(routines[0]).toMatchObject({ enabled: false, nextRunAt: null, nextRuns: [] });
    const preview = routines[1];
    expect(preview).toMatchObject({ ...record, serverTimeZone, nextRunAt: preview.nextRuns[0] });
    expect(preview.nextRuns).toHaveLength(3);
    expect(new Set(preview.nextRuns).size).toBe(3);
    expect(preview.nextRuns).toEqual([...preview.nextRuns].sort());
    expect(app.routines.getRoutine(record.id)).toEqual(record);
  } finally { close(); }
});

test("distill requires the owning side chat and explicit restricted consent", async () => {
  const { app, request, close } = fixture();
  try {
    const main = app.db.getOrCreatePrimaryBotSession();
    const side = app.db.createSession({ kind: "bot", channel: "web_sidechat", title: "Private", parentSessionId: main.id });
    const work = app.db.createSession({
      kind: "work", channel: "work", title: "Review", dataClass: "restricted", parentSessionId: side.id,
      taskSpecJson: JSON.stringify({ goal: "Review", parentSessionId: side.id, changedFiles: ["note.md"] }),
    });
    const review = (callerSessionId: string, allowRestricted: boolean) =>
      request("/api/work/distill", { workSessionId: work.id, callerSessionId, allowRestricted });
    expect((await review(main.id, true)).status).toBe(403);
    expect((await review(side.id, false)).status).toBe(403);
    const response = await review(side.id, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dataClass: "restricted", polishedByModel: false });
  } finally { close(); }
});
