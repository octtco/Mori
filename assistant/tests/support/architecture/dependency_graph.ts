import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// verify.ts may use native tsc (TS 7), which no longer ships the classic JS compiler API.
// Keep its CLI untouched and bootstrap a private parser only when needed by bun test.
function compilerPath(): string {
  const cache = path.join(os.homedir(), ".cache", "personal-agent-typecheck");
  const compiler = "node_modules/typescript/lib/typescript.js";
  const shared = path.join(cache, compiler);
  if (fs.existsSync(shared)) return shared;
  const version = "5.9.3";
  const cwd = path.join(cache, "architecture");
  const parser = path.join(cwd, compiler);
  if (!fs.existsSync(parser)) {
    const cached = path.join(os.homedir(), ".bun/install/cache", `typescript@${version}@@@1/lib/typescript.js`);
    if (fs.existsSync(cached)) return cached;
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({
      private: true, dependencies: { typescript: version },
    }));
    const install = spawnSync("bun", ["install", "--ignore-scripts"], { cwd, encoding: "utf8" });
    if (install.status !== 0) throw new Error(`Cannot prepare TypeScript parser in ${cwd}: ${install.error ?? install.stderr}`);
  }
  return parser;
}

const ts = require(compilerPath());
const transpiler = new Bun.Transpiler({ loader: "ts", trimUnusedImports: true });

export interface Edge {
  from: string;
  to: string;
  line: number;
}

export const location = ({ from, line, to }: Edge) => `${from}:${line} -> ${to}`;

export function dependencyGraphs(srcDir: string) {
  const entries = new Bun.Glob("**/*").scanSync({ cwd: srcDir, dot: true, onlyFiles: true });
  const sourceFiles = [...entries].filter(file => {
    const name = path.basename(file);
    return name !== ".DS_Store" && !name.startsWith("._");
  }).sort();
  const files = new Set(sourceFiles.filter(file => file.endsWith(".ts")));
  const full: Edge[] = [];
  const runtime: Edge[] = [];
  const topLevel: Edge[] = [];
  const external: Edge[] = [];

  for (const from of files) {
    const source = fs.readFileSync(path.join(srcDir, from), "utf8");
    const file = ts.createSourceFile(from, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const emitted = new Set(transpiler.scan(source).imports.filter(i => i.kind === "import-statement").map(i => i.path));

    function add(spec: string, line: number, live: boolean, declaration = false) {
      if (!spec.startsWith(".")) {
        external.push({ from, to: spec, line });
        return;
      }
      const base = path.posix.join(path.posix.dirname(from), spec.split(/[?#]/, 1)[0]!).replace(/\.js$/, ".ts");
      const to = [base, base + ".ts", base + "/index.ts"].find(candidate => files.has(candidate));
      if (!to) throw new Error(`Unresolved dependency: ${from}:${line} -> ${spec}`);
      const edge = { from, to, line };
      full.push(edge);
      if (live) runtime.push(edge);
      if (declaration) topLevel.push(edge);
    }

    // The compiler lives outside tsconfig's resolution roots. Confine its dynamic AST to this visitor.
    function visit(node: ReturnType<typeof ts.createSourceFile>) {
      const line = () => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier?.text;
        if (spec !== undefined) {
          const typeOnly = node.isTypeOnly || node.importClause?.isTypeOnly;
          add(spec, line(), !typeOnly && emitted.has(spec), true);
        }
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        add(node.argument.literal.text, line(), false);
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        add(node.moduleReference.expression.text, line(), !node.isTypeOnly, true);
      } else if (ts.isCallExpression(node)) {
        const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (dynamic || (ts.isIdentifier(node.expression) && node.expression.text === "require")) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg)) {
            add(arg.text, line(), true);
          } else if (dynamic && from === "bootstrap/evolution.ts" && arg?.getText(file) === '`${wtKernelPath}?t=${Date.now()}`') {
            add("../agent/identity/kernel_prompt.ts", line(), true);
          } else {
            throw new Error(`Unregistered computed dependency at ${from}:${line()}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return { sourceFiles, files, full, topLevel, runtime, external };
}

export interface Cycle {
  files: Set<string>;
  edges: Edge[];
  path: Edge[];
}

// Tarjan, followed by one DFS within each disjoint cyclic component to report a real closed walk.
export function cycles(edges: readonly Edge[]): Cycle[] {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from)!.push(edge);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const result: Cycle[] = [];

  function visit(file: string) {
    index.set(file, index.size);
    low.set(file, index.get(file)!);
    stack.push(file);
    active.add(file);
    for (const { to } of outgoing.get(file) ?? []) {
      if (!index.has(to)) {
        visit(to);
        low.set(file, Math.min(low.get(file)!, low.get(to)!));
      } else if (active.has(to)) {
        low.set(file, Math.min(low.get(file)!, index.get(to)!));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const files = new Set<string>();
    do {
      const member = stack.pop()!;
      active.delete(member);
      files.add(member);
    } while (!files.has(file));

    const internal = [...files].flatMap(f => (outgoing.get(f) ?? []).filter(e => files.has(e.to)));
    if (!internal.length) return;
    const path: Edge[] = [];
    const seen = new Set<string>();
    function close(start: string): boolean {
      seen.add(start);
      for (const edge of outgoing.get(start) ?? []) {
        if (!files.has(edge.to)) continue;
        path.push(edge);
        if (edge.to === file || (!seen.has(edge.to) && close(edge.to))) return true;
        path.pop();
      }
      return false;
    }
    close(file);
    result.push({ files, edges: internal, path });
  }

  for (const file of outgoing.keys()) if (!index.has(file)) visit(file);
  return result;
}
