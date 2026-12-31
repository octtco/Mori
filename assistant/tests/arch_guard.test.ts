import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAppsDir } from "../src/agent/core/apps_dir.ts";
import { DEFAULT_ACP_HARD_STALL_SEC, DEFAULT_ACP_SOFT_STALL_SEC } from "../src/agent/orchestration/executors/acp_client.ts";
import { CredentialBroker } from "../src/kernel/cred_broker.ts";
import { KernelDatabase } from "../src/kernel/db.ts";

const assistantDir = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(assistantDir, "..");
const srcDir = path.join(assistantDir, "src");
const kernelDir = path.join(srcDir, "kernel");
const wireContractPath = path.join(repoRoot, "contracts", "wire_contract_v1.json");

interface WireContractDtoSpec {
  ts: string;
  swift: string;
  requiredClientFields: string[];
  coreFields: string[];
}

interface WireContractSnapshot {
  schemaVersion: number;
  dtos: WireContractDtoSpec[];
  coreWebSocketEvents: string[];
}

function loadWireContract(): WireContractSnapshot {
  return JSON.parse(fs.readFileSync(wireContractPath, "utf8")) as WireContractSnapshot;
}

function resolveLiveSwiftCoreDir(): string | null {
  const envOverride = readAppsDir();
  if (envOverride === "none") return null;

  const candidateBases = envOverride
    ? [path.resolve(envOverride)]
    : [
        path.join(repoRoot, "apps"),
        path.resolve(repoRoot, "..", "personal-agent-apps"),
      ];

  for (const base of candidateBases) {
    for (const candidate of [path.join(base, "CompanionKit", "Core"), path.join(base, "apps", "CompanionKit", "Core")]) {
      if (
        fs.existsSync(path.join(candidate, "BackendModels.swift"))
        && fs.existsSync(path.join(candidate, "AssistantAPI.swift"))
      ) {
        return candidate;
      }
    }
  }
  return null;
}

function walkTs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) result.push(full);
  }
  return result.sort();
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of source.matchAll(re)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

function extractBraceBlock(source: string, startIndex: number): string {
  const open = source.indexOf("{", startIndex);
  if (open === -1) throw new Error(`Missing opening brace after index ${startIndex}`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`Unclosed brace block starting at ${open}`);
}

function parseTsInterfaceFields(source: string, interfaceName: string): Set<string> {
  const re = new RegExp(`export\\s+interface\\s+${interfaceName}\\b`);
  const match = re.exec(source);
  if (!match) throw new Error(`TS interface ${interfaceName} not found`);
  const block = extractBraceBlock(source, match.index);
  const fields = new Set<string>();
  let depth = 0;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (depth === 0) {
      const prop = /^([A-Za-z_][A-Za-z0-9_]*)\??\s*:/.exec(line);
      if (prop?.[1]) fields.add(prop[1]);
    }
    for (const ch of line) {
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
  }
  return fields;
}

function parseSwiftStructFields(source: string, structName: string): { all: Set<string>; required: Set<string> } {
  const re = new RegExp(`public\\s+struct\\s+${structName}\\b`);
  const match = re.exec(source);
  if (!match) throw new Error(`Swift struct ${structName} not found`);
  const block = extractBraceBlock(source, match.index);
  const all = new Set<string>();
  const required = new Set<string>();
  let depth = 0;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (depth === 0) {
      // Match stored properties only (`public let/var name: Type`), skipping computed `{ ... }` properties.
      const prop = /^public\s+(?:let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{=]+)$/.exec(line);
      if (prop?.[1] && prop[2]) {
        const name = prop[1];
        const typeStr = prop[2].trim();
        all.add(name);
        if (!typeStr.endsWith("?")) required.add(name);
      }
    }
    for (const ch of line) {
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
  }
  return { all, required };
}

function parseTsRuntimeEventTypes(source: string): Set<string> {
  const marker = source.indexOf("export type RuntimeEvent =");
  if (marker === -1) throw new Error("RuntimeEvent union not found in types.ts");
  const slice = source.slice(marker);
  const types = new Set<string>();
  for (const match of slice.matchAll(/type:\s*"([a-z0-9_.]+)"/g)) {
    if (match[1]) types.add(match[1]);
  }
  return types;
}

function parseSwiftWsEventTypes(source: string): Set<string> {
  const types = new Set<string>();
  for (const match of source.matchAll(/case\s+"([a-z0-9_.]+)"\s*:/g)) {
    if (match[1]) types.add(match[1]);
  }
  return types;
}

describe("Architecture Guard (kernel <- agent & TS <-> Swift contract)", () => {
  test("apps directory honors either opt-out and prefers a non-blank Alcor override", () => {
    expect(readAppsDir({ ALCOR_APPS_DIR: " none ", MORI_APPS_DIR: "/old" })).toBe("none");
    expect(readAppsDir({ ALCOR_APPS_DIR: " ", MORI_APPS_DIR: " none " })).toBe("none");
    expect(readAppsDir({ ALCOR_APPS_DIR: " /new ", MORI_APPS_DIR: "none" })).toBe("/new");
  });

  test("kernel consists strictly of the 5 Phase 2 core files and never imports from agent, eval, or main", () => {
    const kernelFiles = walkTs(kernelDir);
    expect(kernelFiles.map((f) => path.basename(f))).toEqual([
      "cred_broker.ts",
      "db.ts",
      "gateway.ts",
      "process_control.ts",
      "tool_gateway.ts",
    ]);

    for (const file of kernelFiles) {
      const rel = path.relative(srcDir, file);
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      for (const spec of specs) {
        if (!spec.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const relTarget = path.relative(srcDir, resolved);
        const isInsideKernel = relTarget.startsWith(`kernel${path.sep}`);
        const isSharedTypes = relTarget === "types.ts";
        expect({ file: rel, spec, ok: isInsideKernel || isSharedTypes }).toEqual({ file: rel, spec, ok: true });
      }
    }
  });

  test("backend src has zero third-party npm runtime imports", () => {
    const srcFiles = walkTs(srcDir);
    expect(srcFiles.length).toBeGreaterThan(0);

    const forbidden: string[] = [];
    for (const file of srcFiles) {
      const rel = path.relative(srcDir, file);
      for (const spec of extractImportSpecifiers(fs.readFileSync(file, "utf8"))) {
        const isBuiltinOrRelative =
          spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun";
        if (!isBuiltinOrRelative) forbidden.push(`${rel} -> ${spec}`);
      }
    }
    expect(forbidden).toEqual([]);
  });

  test("core TS interfaces stay wire-compatible with contract snapshot and live Swift BackendModels DTOs (when present)", () => {
    const tsTypes = fs.readFileSync(path.join(srcDir, "types.ts"), "utf8");
    const contract = loadWireContract();
    const swiftCoreDir = resolveLiveSwiftCoreDir();
    const swiftModels = swiftCoreDir
      ? fs.readFileSync(path.join(swiftCoreDir, "BackendModels.swift"), "utf8")
      : null;

    expect(contract.dtos.length).toBeGreaterThanOrEqual(7);

    for (const pair of contract.dtos) {
      const tsFields = parseTsInterfaceFields(tsTypes, pair.ts);

      // Every required client field in the frozen wire contract MUST remain present on the TS contract.
      for (const reqField of pair.requiredClientFields) {
        expect({ pair: `${pair.ts}<->${pair.swift}`, field: reqField, presentInTs: tsFields.has(reqField) }).toEqual({
          pair: `${pair.ts}<->${pair.swift}`,
          field: reqField,
          presentInTs: true,
        });
      }

      // Every golden-core shared field MUST exist in TS.
      for (const field of pair.coreFields) {
        expect({ pair: `${pair.ts}<->${pair.swift}`, field, inTs: tsFields.has(field) }).toEqual({
          pair: `${pair.ts}<->${pair.swift}`,
          field,
          inTs: true,
        });
      }

      // When sibling/configured Swift frontend repo is present on disk, also cross-check live Swift structs.
      if (swiftModels) {
        const swift = parseSwiftStructFields(swiftModels, pair.swift);
        for (const reqField of swift.required) {
          expect({ pair: `${pair.ts}<->${pair.swift}`, field: reqField, presentInTs: tsFields.has(reqField) }).toEqual({
            pair: `${pair.ts}<->${pair.swift}`,
            field: reqField,
            presentInTs: true,
          });
        }
        for (const field of pair.coreFields) {
          expect({ pair: `${pair.ts}<->${pair.swift}`, field, inSwift: swift.all.has(field) }).toEqual({
            pair: `${pair.ts}<->${pair.swift}`,
            field,
            inSwift: true,
          });
        }
      }
    }
  });

  test("core WebSocket RuntimeEvent types match contract snapshot and live Swift AssistantAPI event cases (when present)", () => {
    const tsTypes = fs.readFileSync(path.join(srcDir, "types.ts"), "utf8");
    const contract = loadWireContract();
    const swiftCoreDir = resolveLiveSwiftCoreDir();
    const swiftEvents = swiftCoreDir
      ? parseSwiftWsEventTypes(fs.readFileSync(path.join(swiftCoreDir, "AssistantAPI.swift"), "utf8"))
      : null;

    const tsEvents = parseTsRuntimeEventTypes(tsTypes);
    expect(contract.coreWebSocketEvents.length).toBeGreaterThanOrEqual(15);

    for (const eventName of contract.coreWebSocketEvents) {
      expect({ eventName, inTs: tsEvents.has(eventName) }).toEqual({
        eventName,
        inTs: true,
      });
      if (swiftEvents) {
        expect({ eventName, inSwift: swiftEvents.has(eventName) }).toEqual({
          eventName,
          inSwift: true,
        });
      }
    }
  });

  test("SQLite V1.3 Phase 1.5 schema contains exact 12 runtime SoT tables + 2 derived index tables (+ FTS5)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-arch-db-"));
    try {
      const db = new KernelDatabase({
        dataDir: tmpDir,
        migrationsDir: path.join(assistantDir, "migrations"),
      });
      const tables = db.getTableNames();
      const hasFts = db.raw
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cognitive_fts'")
        .get();
      db.close();
      expect(tables).toEqual([
        "approvals_executions",
        "budget_ledger",
        "cognitive_index",
        "delivery_feedback",
        "learning_outbox",
        "lexical_terms",
        "messages",
        "object_links",
        "object_registry",
        "rail_user_prefs",
        "sessions",
        "side_chats",
        "turn_traces",
        "work_attempts",
      ]);
      expect(hasFts?.name).toBe("cognitive_fts");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1 cognition/ depends strictly on kernel/ + cognition/ + types.ts and enforces single-writer boundaries", () => {
    const cognitionDir = path.join(srcDir, "agent", "cognition");
    const cogFiles = walkTs(cognitionDir);
    expect(cogFiles.length).toBeGreaterThanOrEqual(4);

    for (const file of cogFiles) {
      const rel = path.relative(srcDir, file);
      for (const spec of extractImportSpecifiers(fs.readFileSync(file, "utf8"))) {
        if (!spec.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const relTarget = path.relative(srcDir, resolved);
        const allowed = relTarget.startsWith(`kernel${path.sep}`)
          || relTarget.startsWith(`agent${path.sep}cognition${path.sep}`)
          || relTarget === "types.ts";
        expect({ file: rel, spec, allowed }).toEqual({ file: rel, spec, allowed: true });
      }
    }

    // Single-writer guard: ONLY cognitive_index.ts may mutate cognitive_index / lexical_terms / cognitive_fts in src/.
    for (const file of walkTs(srcDir)) {
      const base = path.basename(file);
      if (base === "cognitive_index.ts") continue;
      const content = fs.readFileSync(file, "utf8");
      const writesDerived = /\b(?:INSERT|UPDATE|DELETE)\s+(?:OR\s+\w+\s+)?(?:INTO|FROM)?\s*(?:cognitive_index|lexical_terms|cognitive_fts)\b/i.test(content);
      expect({ file: path.relative(srcDir, file), writesDerived }).toEqual({ file: path.relative(srcDir, file), writesDerived: false });
    }

    // L3 orchestration/ never imports from L4 server/ or main.ts (strict 5-layer acyclic DAG).
    const orchDir = path.join(srcDir, "agent", "orchestration");
    for (const file of walkTs(orchDir)) {
      const rel = path.relative(srcDir, file);
      for (const spec of extractImportSpecifiers(fs.readFileSync(file, "utf8"))) {
        if (!spec.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const relTarget = path.relative(srcDir, resolved);
        const forbidden = relTarget.startsWith(`agent${path.sep}server${path.sep}`) || relTarget === "main.ts";
        expect({ file: rel, spec, forbidden }).toEqual({ file: rel, spec, forbidden: false });
      }
    }
  });

  test("tests never touch real macOS Keychain (CredentialBroker defaults to local_file under bun test)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-arch-keychain-guard-"));
    try {
      const broker = new CredentialBroker({}, { dataDir: tmpDir });
      expect(broker.getStoreKind()).toBe("local_file");
      const defaultBroker = new CredentialBroker({});
      expect(defaultBroker.getStoreKind()).toBe("local_file");

      const testsDir = path.join(assistantDir, "tests");
      for (const file of walkTs(testsDir)) {
        if (path.basename(file) === "arch_guard.test.ts") continue;
        const content = fs.readFileSync(file, "utf8");
        expect({ file: path.basename(file), instantiatesKeychain: /\bnew\s+MacKeychainSecretStore\b/.test(content) })
          .toEqual({ file: path.basename(file), instantiatesKeychain: false });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Let Bun remove TS syntax (including generic call arguments) and comments first.
// Keep literals as single tokens so example calls and embedded braces are inert.
const transpiler = new Bun.Transpiler({ loader: "ts", trimUnusedImports: true });
const tokenPattern = new RegExp([
  /\/\*[^]*?\*\/|\/\/[^\n]*/,
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/,
  /(?<=[(=:,]\s*)\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[a-z]*/,
  /[\w$]+(?:\.\d+)?|===|!==|\S/,
].map(re => re.source).join("|"), "g");

function codeTokens(source: string): string[] {
  const tokens = transpiler.transformSync(source).match(tokenPattern) ?? [];
  return tokens.filter(token => !token.startsWith("/*") && !token.startsWith("//"));
}

// Return the value offsets of direct properties, balancing nested expressions.
function objectFields(tokens: string[], open: number): Map<string, number> {
  const fields = new Map<string, number>();
  let depth = 0;
  for (let i = open + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (depth === 0) {
      if (token === "}") return fields;
      if (i === open + 1 || tokens[i - 1] === ",") {
        if (tokens[i + 1] === ":") fields.set(token, i + 2);
        else if ([",", "}"].includes(tokens[i + 1]!)) fields.set(token, i);
      }
    }
    if ("{[(".includes(token)) depth++;
    if ("}])".includes(token)) depth--;
  }
  throw new Error("Unbalanced object literal");
}

function* callObjects(tokens: string[], method: string, receiver?: string) {
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] !== method || tokens[i - 1] !== "." || (receiver && tokens[i - 2] !== receiver)) continue;
    if (tokens[i + 1] === "(" && tokens[i + 2] === "{") yield objectFields(tokens, i + 2);
  }
}

describe("Engineering rules", () => {
  test("D002: streamModel object calls declare a prompt cache lane or compaction", () => {
    const violations: string[] = [];
    let checked = 0;
    for (const file of walkTs(srcDir)) {
      const rel = path.relative(srcDir, file);
      if (rel === "kernel/gateway.ts" || rel === "agent/execution/side_chat_model.ts") continue;
      const source = fs.readFileSync(file, "utf8");
      if (!source.includes("streamModel")) continue;
      const tokens = codeTokens(source);
      let call = 0;
      for (const request of callObjects(tokens, "streamModel")) {
        checked++;
        call++;
        const start = request.get("metadata");
        const metadata = start !== undefined && tokens[start] === "{" ? objectFields(tokens, start) : undefined;
        if (!metadata?.has("cacheLane") && !metadata?.has("contextCompaction")) {
          violations.push(`${rel}: streamModel #${call} needs metadata.cacheLane or metadata.contextCompaction`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  test("D003: ACP preset decisions stay in the registry", () => {
    for (const file of ["execution_policy.ts", "execution_boundary.ts"]) {
      const tokens = codeTokens(fs.readFileSync(path.join(srcDir, "agent/execution", file), "utf8"));
      const literals = tokens.filter(t => /^["'`](?:claude_code|opencode|codex|agy)["'`]$/.test(t));
      expect(literals, file).toEqual([]);
      const presetBranches = tokens.filter((t, i) =>
        t === "agentId" && ["===", "!=="].includes(tokens[i + 1]!) && /^["'`]/.test(tokens[i + 2]!));
      expect(presetBranches, file).toEqual([]);
    }
  });

  test("D003: both stall defaults come from acp_client with adequate headroom", () => {
    expect(DEFAULT_ACP_HARD_STALL_SEC).toBeGreaterThanOrEqual(180);
    expect(DEFAULT_ACP_SOFT_STALL_SEC).toBeGreaterThan(0);
    expect(DEFAULT_ACP_SOFT_STALL_SEC).toBeLessThan(DEFAULT_ACP_HARD_STALL_SEC);
    for (const [file, unit] of [["main.ts", "SEC"], ["agent/orchestration/executors/acp_executor.ts", "MS"]] as const) {
      const tokens = codeTokens(fs.readFileSync(path.join(srcDir, file), "utf8"));
      const code = tokens.join(" ");
      const imports = [...code.matchAll(/\bimport \{ ([^{}]+) \} from "([^"]+)"/g)];
      const client = imports.filter(m =>
        path.resolve(srcDir, path.dirname(file), m[2]!) === path.join(srcDir, "agent/orchestration/executors/acp_client.ts"))
        .flatMap(m => m[1]!.split(" , "));
      for (const kind of ["HARD", "SOFT"]) {
        const name = `DEFAULT_ACP_${kind}_STALL_${unit}`;
        const binding = client.find(spec => spec.split(" as ")[0] === name);
        expect(binding, file).toBeDefined();
        const local = binding!.split(" as ").at(-1);
        expect(tokens.filter(t => t === local).length, `${file} must use ${name}`).toBeGreaterThan(1);
      }
    }
  });

  test("D005: Bun.serve idle timeout is at least twice the relay keepalive", () => {
    const tokens = codeTokens(fs.readFileSync(path.join(srcDir, "agent/server/server.ts"), "utf8"));
    const servers = [...callObjects(tokens, "serve", "Bun")];
    expect(servers.length).toBeGreaterThan(0);
    for (const options of servers) {
      const index = options.get("idleTimeout");
      expect(index, "Bun.serve needs an explicit numeric idleTimeout").toBeDefined();
      expect([",", "}"]).toContain(tokens[index! + 1]!);
      expect(Number(tokens[index!])).toBeGreaterThanOrEqual(60);
    }
  });

  test("documentation links, decision index and rule frontmatter stay complete", () => {
    const rules = path.join(repoRoot, ".agents/rules");
    const generation = path.join(repoRoot, "generation");
    const readme = path.join(generation, "README.md");
    const files = [path.join(repoRoot, "AGENTS.md")].filter(file => fs.existsSync(file));
    for (const dir of [rules, generation]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) if (name.endsWith(".md")) files.push(path.join(dir, name));
    }
    const indexed = new Set<string>();
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      const dir = path.dirname(file);
      if (dir === rules) {
        const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(source);
        expect(header?.index, file).toBe(0);
        const data = Bun.YAML.parse(header![1]!) as Record<string, unknown>;
        for (const key of ["trigger", "description"]) expect(data?.[key], file).toMatch(/\S/);
      }
      Bun.markdown.render(source, {
        link(_, { href }) {
          const relative = /^\.\.?\//.test(href);
          if (!relative && !(file === readme && href.startsWith("D"))) return "";
          const target = path.resolve(dir, decodeURIComponent(href.split(/[?#]/, 1)[0]!));
          if (relative) expect(fs.existsSync(target), `${file} -> ${href}`).toBe(true);
          if (file === readme) indexed.add(target);
          return "";
        },
      });
    }
    for (const file of files) {
      if (path.dirname(file) === generation && path.basename(file).startsWith("D")) {
        expect(indexed.has(file), `Index ${file} in generation/README.md`).toBe(true);
      }
    }
  });
});
