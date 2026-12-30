import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { LocalDeviceIdentity } from "../../types.ts";

type Entry = { instanceId: string; digest: Buffer; until: number; state?: "CONSUMED" | "EXPIRED" };
type Redeem = {
  code: unknown; expectedInstanceId?: unknown; deviceId?: string; deviceName?: string; platform?: string; clientIp?: string;
};

export class PairingError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export function pairingOrigins(url: URL): string[] {
  const origins = new Set<string>();
  for (const addr of Object.values(networkInterfaces()).flat()) {
    if (addr && !addr.internal && addr.family === "IPv4") {
      const lan = new URL(url.origin);
      lan.hostname = addr.address;
      origins.add(lan.origin);
    }
  }
  origins.add(url.origin);
  return [...origins];
}

export class MobilePairingManager {
  private readonly entries = new Map<string, Entry>();
  private readonly attempts = new Map<string, number[]>();

  constructor(private readonly identity: () => LocalDeviceIdentity, private readonly apiToken = "",
    private readonly now = Date.now, private readonly ttlMs = 60_000) {}

  private prune(now: number) {
    for (const [id, entry] of this.entries) {
      if (now >= entry.until + 60_000) this.entries.delete(id);
      else if (!entry.state && now >= entry.until) entry.state = "EXPIRED";
    }
  }

  createPairing({ baseUrls = [] }: { baseUrls?: string[]; requestedByDeviceId?: string } = {}) {
    const now = this.now();
    this.prune(now);
    const active = [...this.entries].filter(([, e]) => !e.state);
    if (active.length >= 5) this.entries.delete(active[0]![0]);
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    const pairingId = randomUUID();
    const code = randomBytes(32).toString("hex");
    const until = now + this.ttlMs;
    const { deviceId, label, platform } = this.identity();
    this.entries.set(pairingId, { instanceId: deviceId, digest: createHash("sha256").update(code).digest(), until });
    return { pairingId, code, expiresAt: new Date(until).toISOString(), ttlSeconds: this.ttlMs / 1000,
      serverInstanceId: deviceId, serverLabel: label, serverPlatform: platform, suggestedBaseUrls: baseUrls };
  }

  redeemPairing({ code, expectedInstanceId, clientIp = "unknown" }: Redeem) {
    const now = this.now();
    this.prune(now);
    // Reinsert on each accepted attempt so expired IPs form a prefix.
    for (const [ip, times] of this.attempts) {
      if (times.at(-1)! > now - 60_000) break;
      this.attempts.delete(ip);
    }
    const recent = (this.attempts.get(clientIp) ?? []).filter(t => t > now - 60_000);
    if (recent.length >= 12 || (!recent.length && this.attempts.size >= 4096)) {
      throw new PairingError(429, "PAIRING_RATE_LIMITED");
    }
    this.attempts.delete(clientIp);
    this.attempts.set(clientIp, [...recent, now]);
    const digest = createHash("sha256").update(typeof code === "string" ? code : "").digest();
    const entry = [...this.entries.values()].find(e => timingSafeEqual(e.digest, digest));
    if (!entry) throw new PairingError(401, "PAIRING_CODE_INVALID");
    if (entry.state) throw new PairingError(410, "PAIRING_CODE_" + entry.state);
    const { deviceId, label } = this.identity();
    if (entry.instanceId !== deviceId || (expectedInstanceId !== undefined && expectedInstanceId !== deviceId)) {
      throw new PairingError(409, "PAIRING_INSTANCE_MISMATCH");
    }
    entry.state = "CONSUMED";
    return { ok: true, serverInstanceId: deviceId, serverLabel: label, apiToken: this.apiToken, authRequired: !!this.apiToken };
  }

  revokePairing(pairingId?: string) {
    for (const [id, entry] of this.entries) {
      if (!entry.state && (pairingId === undefined || pairingId === id)) this.entries.delete(id);
    }
  }
}
