import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BUILTIN_PROVIDER_SECRETS = ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "CUSTOM_RELAY_API_KEY"] as const;
export const CUSTOM_PROVIDER_SECRET_RE = /^PROVIDER_[a-zA-Z0-9_-]{1,64}_API_KEY$/;
export type BuiltinProviderSecretName = typeof BUILTIN_PROVIDER_SECRETS[number];
export type CustomProviderSecretName = `PROVIDER_${string}_API_KEY`;
export type ProviderSecretName = BuiltinProviderSecretName | CustomProviderSecretName;
export type ManagedSecretName = ProviderSecretName | "BARK_DEVICE_KEY";

export function isProviderSecretName(value: unknown): value is ProviderSecretName {
  return typeof value === "string" && (BUILTIN_PROVIDER_SECRETS.some(name => name === value) || CUSTOM_PROVIDER_SECRET_RE.test(value));
}

export function isManagedSecretName(value: unknown): value is ManagedSecretName {
  return value === "BARK_DEVICE_KEY" || isProviderSecretName(value);
}

export interface CredentialLookupResult {
  present: boolean;
  source: "env" | "keychain" | "local_file" | "none";
  maskedPreview: string | null;
}

export interface SecretStoreBackend {
  readonly kind: "keychain" | "local_file";
  get(account: ManagedSecretName): string | null;
  set(account: ManagedSecretName, value: string): void;
  delete(account: ManagedSecretName): void;
}

const KEYCHAIN_SERVICE = "personal-agent.assistant";
const KEYCHAIN_NOT_FOUND = 44; // errSecItemNotFound (-25300) as an 8-bit exit code.

export function maskSecret(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length <= 10 ? "••••••••" : `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/** macOS Keychain backend using `security -i` stdin writes so secrets never appear in process argv. */
export class MacKeychainSecretStore implements SecretStoreBackend {
  public readonly kind = "keychain" as const;

  public get(account: ManagedSecretName): string | null {
    const p = Bun.spawnSync(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], { stdout: "pipe", stderr: "pipe" });
    if (p.exitCode === KEYCHAIN_NOT_FOUND) return null;
    if (p.exitCode !== 0) throw new Error("Failed to read macOS Keychain credential.");
    return new TextDecoder().decode(p.stdout).trim() || null;
  }

  public set(account: ManagedSecretName, value: string): void {
    if (!isManagedSecretName(account)) throw new Error("Invalid account.");
    const clean = value.trim();
    if (!clean) throw new Error(`Secret '${account}' cannot be empty.`);
    const escaped = clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r|\n/g, "");
    const proc = Bun.spawnSync(["security", "-i"], {
      stdin: new TextEncoder().encode(`add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -w "${escaped}"\n`),
      stdout: "pipe", stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error("Failed to store credential in macOS Keychain.");
    // `security -i` can exit 0 even if an interactive subcommand failed, so verify persistence directly.
    if (this.get(account) !== clean) throw new Error("macOS Keychain did not persist the credential.");
  }

  public delete(account: ManagedSecretName): void {
    const proc = Bun.spawnSync(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0 && proc.exitCode !== KEYCHAIN_NOT_FOUND) throw new Error("Failed to delete macOS Keychain credential.");
  }
}

/** Mode-0600 local secret file backend (used on non-macOS hosts and isolated tests). */
export class LocalFileSecretStore implements SecretStoreBackend {
  public readonly kind = "local_file" as const;
  private readonly filePath: string;
  constructor(dataDir: string) { this.filePath = path.join(path.resolve(dataDir), ".secrets.local.json"); }
  public get(account: ManagedSecretName): string | null { return this.readAll()[account]?.trim() || null; }
  public set(account: ManagedSecretName, value: string): void {
    const clean = value.trim();
    if (!clean) throw new Error(`Secret '${account}' cannot be empty.`);
    const map = this.readAll();
    map[account] = clean;
    this.writeAll(map);
  }
  public delete(account: ManagedSecretName): void {
    const map = this.readAll();
    if (!(account in map)) return;
    delete map[account];
    this.writeAll(map);
  }
  private writeAll(map: Partial<Record<ManagedSecretName, string>>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + "." + crypto.randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }
  private readAll(): Partial<Record<ManagedSecretName, string>> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const p = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (p && typeof p === "object" && !Array.isArray(p)) return p;
    } catch {
      throw new Error("Failed to read local credentials.");
    }
    throw new Error("Invalid local credentials file.");
  }
}

/** Allowlisted secret broker: never exposes raw keys via status responses or agent prompts. */
export class CredentialBroker {
  private readonly store: SecretStoreBackend;
  private readonly storeCache = new Map<ManagedSecretName, string | null>();

  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    options: { store?: SecretStoreBackend; dataDir?: string } = {}
  ) {
    const disableKeychain = env.ASSISTANT_DISABLE_KEYCHAIN === "1"
      || process.env.ASSISTANT_DISABLE_KEYCHAIN === "1"
      || env.NODE_ENV === "test"
      || process.env.NODE_ENV === "test"
      || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(process.argv[1] ?? "");
    const fallbackDir = options.dataDir
      ?? (disableKeychain ? path.join(os.tmpdir(), `personal-agent-test-secrets-${process.pid}`) : process.cwd());
    this.store = options.store
      ?? (process.platform === "darwin" && !disableKeychain
        ? new MacKeychainSecretStore()
        : new LocalFileSecretStore(fallbackDir));
  }

  public getStoreKind(): "keychain" | "local_file" { return this.store.kind; }
  public getOpenAIApiKey(): string | null { return this.getSecret("OPENAI_API_KEY"); }
  public getOpenAIStatus(): CredentialLookupResult { return this.getSecretStatus("OPENAI_API_KEY"); }
  public getProviderApiKey(name: ProviderSecretName): string | null {
    this.assertProviderName(name);
    return this.getSecret(name);
  }
  public getProviderSecretStatus(name: ProviderSecretName): CredentialLookupResult {
    this.assertProviderName(name);
    return this.getSecretStatus(name);
  }

  public getManagedSecret(name: ManagedSecretName): string | null {
    this.assertAllowedName(name);
    return this.getSecret(name);
  }

  public invalidateSecretCache(name: ManagedSecretName): void {
    this.assertAllowedName(name);
    this.storeCache.delete(name);
  }

  /** Reads directly from the underlying secret store (Keychain / local file) with ZERO env-var fallback. */
  public getStoredSecretDirect(name: ManagedSecretName): string | null {
    this.assertAllowedName(name);
    this.storeCache.delete(name);
    const loaded = this.store.get(name);
    this.storeCache.set(name, loaded);
    return loaded;
  }

  public setManagedSecret(name: ManagedSecretName, value: string): CredentialLookupResult {
    this.assertAllowedName(name);
    const clean = value.trim();
    try {
      this.store.set(name, clean);
      this.storeCache.set(name, clean);
    } catch (err) {
      // Never retain stale cache if underlying store partially wrote or threw during readback verification.
      this.storeCache.delete(name);
      throw err;
    }
    return this.getSecretStatus(name);
  }

  public deleteManagedSecret(name: ManagedSecretName): CredentialLookupResult {
    this.assertAllowedName(name);
    try {
      this.store.delete(name);
      this.storeCache.set(name, null);
    } catch (err) {
      // Never retain stale cached secret if underlying delete took effect before throwing.
      this.storeCache.delete(name);
      throw err;
    }
    return this.getSecretStatus(name);
  }

  public getSecretsForRedaction(): string[] {
    const names = new Set<ManagedSecretName>([...BUILTIN_PROVIDER_SECRETS, "BARK_DEVICE_KEY", ...this.storeCache.keys()]);
    const values: string[] = [];
    for (const name of names) {
      try {
        const value = this.getSecret(name);
        if (value) values.push(value);
      } catch {
        // Redaction must remain fail-open if Keychain is temporarily locked; still honor env secrets.
        const fallback = this.env[name]?.trim();
        if (fallback) values.push(fallback);
      }
    }
    return values;
  }

  public getSecretStatus(name: ManagedSecretName): CredentialLookupResult {
    this.assertAllowedName(name);
    const fromStore = this.readFromStoreCached(name);
    if (fromStore) return { present: true, source: this.store.kind, maskedPreview: maskSecret(fromStore) };
    const fromEnv = this.env[name]?.trim();
    if (fromEnv) return { present: true, source: "env", maskedPreview: maskSecret(fromEnv) };
    return { present: false, source: "none", maskedPreview: null };
  }

  private readFromStoreCached(name: ManagedSecretName): string | null {
    if (this.storeCache.has(name)) return this.storeCache.get(name) ?? null;
    const loaded = this.store.get(name);
    this.storeCache.set(name, loaded);
    return loaded;
  }

  private getSecret(name: ManagedSecretName): string | null {
    return this.readFromStoreCached(name) || this.env[name]?.trim() || null;
  }

  private assertProviderName(name: ManagedSecretName): void {
    if (!isProviderSecretName(name)) throw new Error("Not a provider secret.");
  }

  private assertAllowedName(name: ManagedSecretName): void {
    if (!isManagedSecretName(name)) throw new Error("Unmanaged secret key rejected.");
  }
}
