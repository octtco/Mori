import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PRIVATE_SCOPE_TOOLS } from "../src/agent/core/context_builder.ts";
import { createLocalFsReadTool, isSensitiveLocalPath } from "../src/agent/tools/local_fs_read.ts";
import { validateEvolutionPatchPaths } from "../src/agent/orchestration/self_evolution_service.ts";
import { bootstrapAssistant, loadConfig } from "../src/main.ts";
import { LocalFileSecretStore } from "../src/kernel/cred_broker.ts";

function makeTempFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-local-fs-read-"));
  const homeDir = path.join(base, "home");
  const repoRoot = path.join(base, "repo");
  const outsideDir = path.join(base, "outside");

  fs.mkdirSync(path.join(homeDir, "Documents", "01_Projects", "game"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, "Desktop"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".config", "personal-agent-relay"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "assistant", "src", "agent", "tools"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(
    path.join(homeDir, "Documents", "01_Projects", "game", "README.md"),
    "# My Local Game\nline 2: boss fight logic\nline 3: api_key=sk-test-123456789012345678901234\n",
  );
  fs.writeFileSync(path.join(homeDir, "Documents", "01_Projects", "game", "sprite.bin"), Buffer.from([0, 1, 2, 3, 255]));
  fs.writeFileSync(path.join(homeDir, "Desktop", "todo.txt"), "finish game level 1\n");
  fs.writeFileSync(path.join(homeDir, ".env"), "SECRET_KEY=topsecret\n");
  fs.writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "PRIVATE KEY MATERIAL\n");
  fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), "api_key = 'sk-codex-secret'\n");
  fs.writeFileSync(path.join(homeDir, ".config", "personal-agent-relay", "assistant.token"), "relay-token-xyz\n");
  fs.writeFileSync(path.join(homeDir, "Desktop", "LocalSigning.xcconfig"), "DEVELOPMENT_TEAM = ABC\n");
  fs.writeFileSync(path.join(homeDir, "Desktop", "cert.pem"), "-----BEGIN PRIVATE KEY-----\n");
  fs.writeFileSync(path.join(repoRoot, "assistant", "src", "agent", "tools", "workspace.ts"), "export function createWorkspaceTools() {}\n");
  fs.writeFileSync(path.join(outsideDir, "host_secret.txt"), "outside allowed root\n");

  fs.symlinkSync(path.join(outsideDir, "host_secret.txt"), path.join(homeDir, "Desktop", "escape_link.txt"));
  fs.symlinkSync(path.join(homeDir, ".ssh", "id_rsa"), path.join(homeDir, "Desktop", "ssh_link.txt"));

  return {
    base,
    homeDir,
    repoRoot,
    outsideDir,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

describe("local_fs_read (host read-only outside workspace) + self-evolution allowlist", () => {
  test("lists, finds, reads, and greps files under ~ and self_repo with inline secret scrubbing", async () => {
    const fx = makeTempFixture();
    try {
      const tool = createLocalFsReadTool({
        homeDir: fx.homeDir,
        repoRoot: fx.repoRoot,
        getDynamicSecrets: () => ["sk-test-123456789012345678901234"],
      });

      expect(tool.descriptor.sideEffect).toBe(false);
      expect(tool.descriptor.defaultPermission).toBe("auto_allow");
      expect(PRIVATE_SCOPE_TOOLS.has("local_fs_read")).toBe(true);

      // 1. Find user's local `game` folder without knowing its full path
      const findRes = (await tool.execute({ action: "find", query: "game" }, {} as never)).output as {
        count: number;
        matches: Array<{ name: string; path: string; kind: string }>;
      };
      expect(findRes.count).toBeGreaterThanOrEqual(1);
      expect(findRes.matches.some((m) => m.name === "game" && m.kind === "dir" && m.path.includes("01_Projects/game"))).toBe(true);

      // 2. Read file with line bounds and verify inline secret scrubbing
      const readRes = (await tool.execute({
        action: "read",
        path: "~/Documents/01_Projects/game/README.md",
        startLine: 1,
        endLine: 3,
      }, {} as never)).output as { content: string; totalLines: number; path: string };
      expect(readRes.path).toBe("~/Documents/01_Projects/game/README.md");
      expect(readRes.content).toContain("# My Local Game");
      expect(readRes.content).toContain("boss fight logic");
      expect(readRes.content).not.toContain("sk-test-123456789012345678901234");

      // 3. Binary file returns clean metadata instead of raw bytes
      const binRes = (await tool.execute({
        action: "read",
        path: "~/Documents/01_Projects/game/sprite.bin",
      }, {} as never)).output as { isBinary: boolean; sizeBytes: number };
      expect(binRes.isBinary).toBe(true);
      expect(binRes.sizeBytes).toBe(5);

      // 4. Inspect Alcor's own source code via `self_repo` alias
      const selfList = (await tool.execute({
        action: "list",
        path: "self_repo/assistant/src/agent/tools",
      }, {} as never)).output as { entries: Array<{ name: string; path: string }> };
      expect(selfList.entries.some((e) => e.name === "workspace.ts" && e.path === "self_repo/assistant/src/agent/tools/workspace.ts")).toBe(true);

      const selfGrep = (await tool.execute({
        action: "grep",
        path: "self_repo",
        query: "createWorkspaceTools",
      }, {} as never)).output as { count: number; matches: Array<{ path: string; line: number }> };
      expect(selfGrep.count).toBe(1);
      expect(selfGrep.matches[0]?.path).toBe("self_repo/assistant/src/agent/tools/workspace.ts");
    } finally {
      fx.cleanup();
    }
  });

  test("finds depth-5 files by default, reports max_depth honestly when capped, supports omitted query & global mtime top-K, and surfaces skippedByPolicy", async () => {
    const fx = makeTempFixture();
    try {
      const deepDir = path.join(fx.repoRoot, "data", "assistant", "dreaming", "reflections");
      fs.mkdirSync(deepDir, { recursive: true });
      fs.mkdirSync(path.join(fx.repoRoot, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(fx.repoRoot, "node_modules", "pkg", "2026-12-23_ignored.md"), "ignored");

      // Create >10 older files at shallow depth and 3 newest files at depth 5 so mtime top-K MUST scan past maxResults!
      const baseMs = Date.now() - 3_600_000;
      const wsPath = path.join(fx.repoRoot, "assistant", "src", "agent", "tools", "workspace.ts");
      fs.utimesSync(wsPath, new Date(baseMs - 10_000), new Date(baseMs - 10_000));
      for (let i = 0; i < 12; i += 1) {
        const p = path.join(fx.repoRoot, `old_${String(i).padStart(2, "0")}.txt`);
        fs.writeFileSync(p, `old ${i}`);
        const t = new Date(baseMs + i * 1_000);
        fs.utimesSync(p, t, t);
      }
      const newestFiles = [
        { name: "2026-12-23_alcor.md", offsetMs: 100_000 },
        { name: "2026-12-23_antigravity.md", offsetMs: 200_000 },
        { name: "2026-12-23_codex63.md", offsetMs: 300_000 },
      ];
      for (const nf of newestFiles) {
        const p = path.join(deepDir, nf.name);
        fs.writeFileSync(p, `# ${nf.name}\nmarker_depth5_token\n`);
        const t = new Date(baseMs + 3_000_000 + nf.offsetMs);
        fs.utimesSync(p, t, t);
      }

      const tool = createLocalFsReadTool({ homeDir: fx.homeDir, repoRoot: fx.repoRoot });

      // 1. Default maxDepth (8) finds depth-5 files cleanly & reports policy-skipped dirs
      const defaultFind = (await tool.execute({
        action: "find",
        path: "self_repo",
        query: "2026-12-23",
      }, {} as never)).output as {
        count: number;
        truncated: boolean;
        stoppedReason: string;
        skippedByPolicy?: string[];
        matches: Array<{ name: string; path: string; updatedAt?: string }>;
      };
      expect(defaultFind.count).toBe(3);
      expect(defaultFind.stoppedReason).toBe("complete");
      expect(defaultFind.truncated).toBe(false);
      expect(defaultFind.skippedByPolicy).toContain("node_modules");
      expect(defaultFind.matches.every((m) => typeof m.updatedAt === "string" && m.updatedAt.length > 0)).toBe(true);

      // 2. Capped maxDepth=4 MUST report stoppedReason="max_depth" & truncated=true (never falsely "complete")
      const cappedFind = (await tool.execute({
        action: "find",
        path: "self_repo",
        query: "2026-12-23",
        maxDepth: 4,
      }, {} as never)).output as {
        count: number;
        truncated: boolean;
        depthTruncated?: boolean;
        stoppedReason: string;
      };
      expect(cappedFind.count).toBe(0);
      expect(cappedFind.stoppedReason).toBe("max_depth");
      expect(cappedFind.truncated).toBe(true);
      expect(cappedFind.depthTruncated).toBe(true);

      // 3. Omitted query + sortBy="mtime" (default desc) returns TRUE newest top-3 across whole tree even with maxResults=3
      const recentFind = (await tool.execute({
        action: "find",
        path: "self_repo",
        sortBy: "mtime",
        kind: "file",
        maxResults: 3,
      }, {} as never)).output as {
        query: string;
        count: number;
        totalMatched?: number;
        truncated: boolean;
        matches: Array<{ name: string; path: string; updatedAt?: string }>;
      };
      expect(recentFind.query).toBe("*");
      expect(recentFind.count).toBe(3);
      expect(recentFind.truncated).toBe(true);
      expect(recentFind.totalMatched).toBeGreaterThan(3);
      expect(recentFind.matches.map((m) => m.name)).toEqual([
        "2026-12-23_codex63.md",
        "2026-12-23_antigravity.md",
        "2026-12-23_alcor.md",
      ]);

      // 4. list with sortBy="mtime" sorts newest first
      const recentList = (await tool.execute({
        action: "list",
        path: "self_repo/data/assistant/dreaming/reflections",
        sortBy: "mtime",
      }, {} as never)).output as {
        sortBy: string;
        sortOrder: string;
        entries: Array<{ name: string }>;
      };
      expect(recentList.sortBy).toBe("mtime");
      expect(recentList.sortOrder).toBe("desc");
      expect(recentList.entries.map((e) => e.name)).toEqual([
        "2026-12-23_codex63.md",
        "2026-12-23_antigravity.md",
        "2026-12-23_alcor.md",
      ]);

      // 5. grep honors depth truncation honestly too
      const cappedGrep = (await tool.execute({
        action: "grep",
        path: "self_repo",
        query: "marker_depth5_token",
        maxDepth: 4,
      }, {} as never)).output as {
        count: number;
        truncated: boolean;
        stoppedReason: string;
      };
      expect(cappedGrep.count).toBe(0);
      expect(cappedGrep.stoppedReason).toBe("max_depth");
      expect(cappedGrep.truncated).toBe(true);

      const fullGrep = (await tool.execute({
        action: "grep",
        path: "self_repo",
        query: "marker_depth5_token",
      }, {} as never)).output as { count: number; stoppedReason: string };
      expect(fullGrep.count).toBe(3);
      expect(fullGrep.stoppedReason).toBe("complete");

      // 6. Empty or policy-only directory sitting right at maxDepth MUST NOT falsely claim max_depth/truncated
      const boundaryRoot = path.join(fx.homeDir, "BoundaryCheck");
      fs.mkdirSync(path.join(boundaryRoot, "empty_leaf"), { recursive: true });
      fs.mkdirSync(path.join(boundaryRoot, "policy_only_leaf", "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(boundaryRoot, "policy_only_leaf", "node_modules", "pkg", "x.js"), "x");
      const emptyBoundaryFind = (await tool.execute({
        action: "find",
        path: "~/BoundaryCheck",
        query: "nope",
        maxDepth: 1,
      }, {} as never)).output as { count: number; stoppedReason: string; truncated: boolean; depthTruncated?: boolean };
      expect(emptyBoundaryFind.count).toBe(0);
      expect(emptyBoundaryFind.stoppedReason).toBe("complete");
      expect(emptyBoundaryFind.truncated).toBe(false);
      expect(emptyBoundaryFind.depthTruncated).toBeUndefined();

      // 7. query containing '/' matches relative path cleanly
      const slashFind = (await tool.execute({
        action: "find",
        path: "self_repo",
        query: "reflections/2026-12-23",
      }, {} as never)).output as { count: number; matches: Array<{ name: string }> };
      expect(slashFind.count).toBe(3);

      // 8. sortBy="mtime" with sortOrder="asc" returns oldest files first
      const oldestFind = (await tool.execute({
        action: "find",
        path: "self_repo",
        sortBy: "mtime",
        sortOrder: "asc",
        kind: "file",
        maxResults: 2,
      }, {} as never)).output as { matches: Array<{ name: string }> };
      expect(oldestFind.matches[0]?.name).toBe("workspace.ts");
      expect(oldestFind.matches[1]?.name).toBe("old_00.txt");

      // 9. homeDir with maxDepth=1 reports max_depth honestly (Documents/Desktop have children)
      const homeDepth1 = (await tool.execute({
        action: "find",
        path: "~",
        query: "game",
        maxDepth: 1,
      }, {} as never)).output as { count: number; stoppedReason: string; truncated: boolean; depthTruncated?: boolean };
      expect(homeDepth1.count).toBe(0);
      expect(homeDepth1.stoppedReason).toBe("max_depth");
      expect(homeDepth1.truncated).toBe(true);
      expect(homeDepth1.depthTruncated).toBe(true);

      // 10. list(sortBy="mtime") with maxResults cap returns stoppedReason="max_results" & truncated=true
      const cappedList = (await tool.execute({
        action: "list",
        path: "self_repo/data/assistant/dreaming/reflections",
        sortBy: "mtime",
        maxResults: 2,
      }, {} as never)).output as {
        count: number;
        truncated: boolean;
        stoppedReason: string;
        entries: Array<{ name: string }>;
      };
      expect(cappedList.count).toBe(2);
      expect(cappedList.truncated).toBe(true);
      expect(cappedList.stoppedReason).toBe("max_results");
      expect(cappedList.entries.map((e) => e.name)).toEqual([
        "2026-12-23_codex63.md",
        "2026-12-23_antigravity.md",
      ]);
    } finally {
      fx.cleanup();
    }
  });

  test("hard-blocks sensitive paths, outside-root escapes, and symlink escapes", async () => {
    const fx = makeTempFixture();
    try {
      const tool = createLocalFsReadTool({ homeDir: fx.homeDir, repoRoot: fx.repoRoot });

      const blockedPaths = [
        "~/.env",
        "~/.ssh/id_rsa",
        "~/.codex/config.toml",
        "~/.config/personal-agent-relay/assistant.token",
        "~/Desktop/LocalSigning.xcconfig",
        "~/Desktop/cert.pem",
        "~/Desktop/escape_link.txt",
        "~/Desktop/ssh_link.txt",
        path.join(fx.outsideDir, "host_secret.txt"),
        "~/../outside/host_secret.txt",
      ];

      for (const target of blockedPaths) {
        await expect(tool.execute({ action: "read", path: target }, {} as never)).rejects.toThrow(/Access denied/i);
      }

      // Listing Desktop must silently skip sensitive files and symlink escapes
      const desktopList = (await tool.execute({ action: "list", path: "~/Desktop" }, {} as never)).output as {
        entries: Array<{ name: string }>;
        skippedSensitive: number;
      };
      expect(desktopList.entries.map((e) => e.name)).toEqual(["todo.txt"]);
      expect(desktopList.skippedSensitive).toBeGreaterThanOrEqual(3);

      // Direct path classifier checks
      expect(isSensitiveLocalPath("/Users/alice/Library/Keychains/login.keychain-db")).toBe(true);
      expect(isSensitiveLocalPath("/Users/alice/Documents/01_Projects/game/README.md")).toBe(false);
    } finally {
      fx.cleanup();
    }
  });

  test("bootstrapAssistant registers local_fs_read and self_evolution allows main.ts/types.ts while keeping kernel locked", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcor-boot-localfs-"));
    try {
      const app = bootstrapAssistant(
        loadConfig(["--data-dir", tmpDir, "--port", "0", "--provider", "mock"], {}),
        {
          disableHttpServer: true,
          secretStore: new LocalFileSecretStore(path.join(tmpDir, "secrets.json")),
          env: { ASSISTANT_PIM_BACKEND: "memory" },
        },
      );
      try {
        const names = app.toolGateway.listDescriptors().map((d) => d.name);
        expect(names).toContain("local_fs_read");
        expect(names).toContain("workspace_read");
        expect(names).toContain("workspace_write");

        const evoAllowed = validateEvolutionPatchPaths([
          "assistant/src/agent/tools/local_fs_read.ts",
          "assistant/src/main.ts",
          "assistant/src/types.ts",
          "assistant/tests/local_fs_read.test.ts",
        ]);
        expect(evoAllowed.allowed).toBe(true);

        const evoKernelBlocked = validateEvolutionPatchPaths(["assistant/src/kernel/process_control.ts"]);
        expect(evoKernelBlocked.allowed).toBe(false);
        expect(evoKernelBlocked.violations[0]?.code).toBe("forbidden_kernel");
      } finally {
        await app.shutdown();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
