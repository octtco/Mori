import { resolveSideChatCapabilities } from "../../cognition/side_chat_policy.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readWorkspaceImage, saveUploadedImage } from "../../core/context_builder.ts";
import type { ReversibleWorkspace } from "../../tools/workspace.ts";
import type { ApiRouterDeps } from "../http/contracts.ts";
import { defineRoute } from "../http/router.ts";
import type { RequestContext } from "../http/context.ts";
import { readJson, parseIfMatch } from "../http/body.ts";
import { json, err, sha256Text } from "../http/response.ts";

const keys = ["db", "objectRegistry", "workspace"] as const;
type Deps = Pick<ApiRouterDeps, typeof keys[number]>;
const route = defineRoute<Deps>(keys);

const MAX_UPLOAD_TEXT_BYTES = 1_048_576;

function importWorkspaceUpload(workspace: ReversibleWorkspace, filename: string, content: string) {
  const cleaned = filename.replace(/[^\p{L}\p{N}._-]/gu, "").replace(/^\.+/, "");
  const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  let safeName = "";
  for (const ch of Array.from(cleaned).slice(0, 80)) {
    if (Buffer.byteLength(`${stamp}-${safeName}${ch}`) > 240) break;
    safeName += ch;
  }
  safeName ||= "attachment";
  const file = workspace.writeFile(`inbox_files/${stamp}-${safeName}`, content);
  const fullIncluded = content.length <= 16_000;
  return { workspacePath: file.path, basename: safeName, sizeBytes: file.sizeBytes, preview: content.slice(0, 4_000), fullIncluded, content: fullIncluded ? content : undefined };
}

function readFile({ url }: RequestContext, deps: Deps) {
  if (!deps.workspace) return err("Workspace unavailable.", 503);
  const filePath = url.searchParams.get("path");
  if (!filePath) return err("A file path is required.");
  try {
    const bytes = deps.workspace.readFileBytes(filePath), file = deps.workspace.inspectFile(filePath, bytes);
    if (url.pathname.endsWith("/download")) {
      const name = encodeURIComponent(file.basename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
      return new Response(bytes, { headers: {
        "Content-Type": file.mimeType, "Content-Disposition": `attachment; filename*=UTF-8''${name}`,
        "Cache-Control": "private, no-store", "Vary": "Authorization", "X-Content-Type-Options": "nosniff",
      } });
    }
    const obj = deps.objectRegistry?.ensureObject({
      kind: "file", stableKey: file.path, currentPath: file.path,
      inodeKey: file.inodeKey, contentHash: file.contentHash, title: file.basename,
    });
    const etagHeaders = file.contentHash ? { ETag: `"${file.contentHash}"` } : undefined;
    const baseDto = {
      path: file.path, basename: file.basename, sizeBytes: file.sizeBytes, updatedAt: file.updatedAt,
      mimeType: file.mimeType, isText: file.isText, isImage: file.isImage, snapshotsCount: file.snapshotsCount,
      contentHash: file.contentHash, ...(obj ? { objectId: obj.objectId } : {}),
    };
    if (!file.isText) return json(baseDto, 200, etagHeaders);
    const max = 512 * 1024, truncated = bytes.length > max;
    const content = new TextDecoder().decode(bytes.subarray(0, max), { stream: truncated });
    return json({ ...baseDto, content, truncated }, 200, etagHeaders);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return err("File not found.", 404);
    return err("Invalid workspace file path or file.");
  }
}

export const workspaceRoutes = [
  route("GET", "/api/workspace/files", ({ url }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const q = url.searchParams.get("q")?.trim().toLowerCase();
    const rawFiles = deps.workspace.listFilesDetailed(url.searchParams.get("dir") ?? ".");
    const registered = deps.objectRegistry ? deps.objectRegistry.reconcileWorkspaceFiles(rawFiles) : null;
    const files = rawFiles.map((f) => ({
      path: f.path, basename: f.basename, sizeBytes: f.sizeBytes, updatedAt: f.updatedAt,
      mimeType: f.mimeType, isText: f.isText, isImage: f.isImage, snapshotsCount: f.snapshotsCount,
      contentHash: f.contentHash,
      ...(registered?.get(f.path) ? { objectId: registered.get(f.path)!.objectId } : {}),
    }));
    return json({ workspaceRoot: deps.workspace.workspaceDir, files: q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files });
  }),

  route("GET", "/api/workspace/file", readFile),

  route("GET", "/api/workspace/file/download", readFile),

  route("PUT", "/api/workspace/file", async ({ req }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const MAX_EDITABLE_TEXT_BYTES = 512 * 1024;
    const body = await readJson<{ path?: unknown; content?: unknown; expectedHash?: unknown; force?: unknown; requireExisting?: unknown; createNew?: unknown }>(req);
    if (typeof body?.path !== "string" || !body.path.trim()) return err("A file path is required.");
    if (typeof body?.content !== "string" || body.content.includes("\0")) return err("Text content without NUL bytes is required.");
    if (body.requireExisting === true && body.createNew === true) {
      return err("Cannot combine `requireExisting: true` with `createNew: true`.", 400);
    }
    if (body.force === true) {
      return json({
        error: "禁止盲目强制覆盖文件，请携带最新磁盘哈希进行冲突合并后保存。",
        code: "FORCE_OVERWRITE_FORBIDDEN",
      }, 409);
    }
    const incomingBytes = Buffer.byteLength(body.content, "utf8");
    if (incomingBytes > MAX_EDITABLE_TEXT_BYTES) {
      return json({
        error: "草稿内容超过 512 KB 在线编辑上限，请精简后再保存。",
        code: "DRAFT_TOO_LARGE",
        sizeBytes: incomingBytes,
        maxBytes: MAX_EDITABLE_TEXT_BYTES,
      }, 413);
    }

    const createNew = body.createNew === true;
    const expectedHash = parseIfMatch(req, body.expectedHash);

    // Check stat BEFORE readFileBytes so disk files >2 MiB return 413 FILE_TOO_LARGE_READONLY instead of 400!
    const existingStat = deps.workspace.statSafeFile(body.path);
    let writtenPath: string;
    if (existingStat !== null) {
      if (Number(existingStat.stat.size) > MAX_EDITABLE_TEXT_BYTES) {
        return json({
          error: "该文件超过 512 KB 只读预览上限，禁止在线覆盖保存。",
          code: "FILE_TOO_LARGE_READONLY",
          sizeBytes: Number(existingStat.stat.size),
          maxBytes: MAX_EDITABLE_TEXT_BYTES,
        }, 413);
      }
      if (createNew) {
        return json({ error: "目标文件已存在，请更换文件名。", code: "FILE_ALREADY_EXISTS" }, 409);
      }
      if (!expectedHash) {
        return json({ error: "更新已有文件必须提供版本校验哈希（expectedHash / If-Match）。", code: "PRECONDITION_REQUIRED" }, 428);
      }
      const checked = deps.workspace.writeFileWithHashCheck(body.path, body.content, expectedHash, MAX_EDITABLE_TEXT_BYTES);
      if (!checked.ok) {
        if (checked.reason === "deleted") {
          return json({
            error: "原文件已被外部删除，请选择「另存为新文件」保留你的内容。",
            code: "FILE_DELETED",
            deleted: true,
          }, 404);
        }
        if (checked.reason === "too_large_readonly") {
          return json({
            error: "该文件超过 512 KB 只读预览上限或非文本文件，禁止覆盖保存。",
            code: "FILE_TOO_LARGE_READONLY",
            maxBytes: MAX_EDITABLE_TEXT_BYTES,
          }, 413);
        }
        if (checked.reason === "conflict") {
          return json({
            conflict: true,
            code: "FILE_CONFLICT",
            error: "Workspace file changed externally on disk; preserved external version and saved draft copy.",
            expectedHash,
            diskHash: checked.diskHash,
            diskContent: checked.diskContent,
            conflictPath: checked.conflictPath,
          }, 409);
        }
        return err("Workspace write conflict.", 409);
      }
      writtenPath = checked.path;
    } else {
      if (!createNew) {
        return json({
          error: "原文件已被外部删除，请选择「另存为新文件」保留你的内容。",
          code: "FILE_DELETED",
          deleted: true,
        }, 404);
      }
      try {
        const created = deps.workspace.writeFileExclusiveNew(body.path, body.content, MAX_EDITABLE_TEXT_BYTES);
        writtenPath = created.path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return json({ error: "目标文件已存在，请更换文件名。", code: "FILE_ALREADY_EXISTS" }, 409);
        }
        throw error;
      }
    }

    // Compute response `contentHash`, `sizeBytes`, and `ETag` strictly from the EXACT committed payload (`body.content`),
    // NEVER re-reading the file from disk to build ETag — otherwise a concurrent external write right after `renameSync`
    // could pair response `content: v2` with `ETag: hash(v3)`, causing the next client save to clobber `v3`.
    const committedBytes = Buffer.byteLength(body.content, "utf8");
    const committedHash = sha256Text(body.content);
    let file: ReturnType<ReversibleWorkspace["inspectFile"]> | null = null;
    try {
      file = deps.workspace.inspectFile(writtenPath, Buffer.from(body.content, "utf8"));
    } catch {
      file = null;
    }
    const effectivePath = file?.path ?? writtenPath;
    const effectiveBasename = file?.basename ?? path.basename(effectivePath);
    let obj: { objectId: string } | undefined;
    try {
      obj = deps.objectRegistry?.ensureObject({
        kind: "file", stableKey: effectivePath, currentPath: effectivePath,
        inodeKey: file?.inodeKey ?? null, contentHash: committedHash, title: effectiveBasename,
      });
    } catch {
      obj = undefined;
    }
    return json({
      path: effectivePath,
      basename: effectiveBasename,
      sizeBytes: committedBytes,
      updatedAt: file?.updatedAt ?? new Date().toISOString(),
      mimeType: file?.mimeType ?? "text/plain",
      isText: file?.isText ?? true,
      isImage: file?.isImage ?? false,
      snapshotsCount: file?.snapshotsCount ?? 0,
      contentHash: committedHash,
      ...(obj ? { objectId: obj.objectId } : {}),
      content: body.content,
      truncated: false,
    }, 200, { ETag: `"${committedHash}"` });
  }),

  route("POST", "/api/workspace/file/undo", async ({ req }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const body = await readJson<{ path?: unknown }>(req);
    if (typeof body?.path !== "string") return err("A file path is required.");
    return json({ restored: deps.workspace.undoLatest(body.path) });
  }),

  route("POST", "/api/workspace/import-image", async ({ req }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const b = await readJson<{ filename?: unknown; dataBase64?: unknown; sessionId?: string } | null>(req);
    if (b?.sessionId !== undefined && (typeof b.sessionId !== "string" || !resolveSideChatCapabilities(deps.db.getSession(b.sessionId)).allowAttachments)) return err("Upload forbidden.", 403);
    if (typeof b?.dataBase64 !== "string" || (b.filename !== undefined && typeof b.filename !== "string")) return err("Expected image base64 and an optional filename.");
    const image = saveUploadedImage(deps.workspace.workspaceDir, { filename: typeof b.filename === "string" ? b.filename : "image", dataBase64: b.dataBase64 });
    return json({ image, url: "/api/workspace/image?path=" + encodeURIComponent(image.workspacePath) }, 201);
  }),

  route("GET", "/api/workspace/image", ({ url }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const wp = url.searchParams.get("path");
    if (!wp) return err("An image path is required.");
    try {
      const { bytes, attachment } = readWorkspaceImage(deps.workspace.workspaceDir, wp, true);
      return new Response(bytes, { headers: { "Content-Type": attachment.mimeType, "Cache-Control": "private, no-store", "Vary": "Authorization", "X-Content-Type-Options": "nosniff" } });
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? err("Image not found.", 404) : err("Invalid workspace image path or file.");
    }
  }),

  route("POST", "/api/workspace/import-upload", async ({ req }, deps) => {
    if (!deps.workspace) return err("Workspace unavailable.", 503);
    const b = await readJson<{ filename?: unknown; content?: unknown; sessionId?: string } | null>(req);
    if (b?.sessionId !== undefined && (typeof b.sessionId !== "string" || !resolveSideChatCapabilities(deps.db.getSession(b.sessionId)).allowAttachments)) return err("Upload forbidden.", 403);
    if (typeof b?.filename !== "string" || !b.filename.trim()) return err("A filename is required.");
    if (typeof b.content !== "string" || b.content.includes("\0") || Buffer.byteLength(b.content) > MAX_UPLOAD_TEXT_BYTES) {
      return err(`Content must be text without NUL bytes and at most ${MAX_UPLOAD_TEXT_BYTES} bytes.`);
    }
    return json(importWorkspaceUpload(deps.workspace, b.filename, b.content), 201);
  }),
];
