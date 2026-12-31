import type { RequestContext } from "./context.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";
type Result = Response | null;
type Handler<D, C, P> = (context: C, deps: D, params: P) => Result | Promise<Result>;

export interface Route<D, C = RequestContext> {
  readonly method: Method;
  readonly pattern: string;
  readonly handle: Handler<D, C, Record<string, string>>;
}

export type SubRouter<D, C = RequestContext> = readonly Route<D, C>[];

// Keep captures raw. Only the endpoints that historically decoded an ID should decode it.
type Segment<S> = S extends `:${infer K}?` ? { [N in K]?: string }
  : S extends `:${infer K}(${string})` ? { [N in K]: string }
  : S extends `:${infer K}` ? { [N in K]: string } : unknown;
type Params<P> = P extends `${infer First}/${infer Rest}` ? Segment<First> & Params<Rest> : Segment<P>;

export function defineRoute<D, C = RequestContext>(keys: readonly (keyof D)[]) {
  return <P extends string>(method: Method, pattern: P, handle: Handler<D, C, Params<P>>): Route<D, C> => ({
    method, pattern,
    handle(ctx, deps, params) {
      // Project only the matched domain, using the same keys as its Pick type.
      const slice = {} as D;
      for (const key of keys) slice[key] = deps[key];
      return handle(ctx, slice, params as Params<P>);
    },
  });
}

interface SegmentMatcher {
  name?: string;
  values?: string[];
}

// Finite alternatives and one optional trailing parameter are the only pattern extensions.
// Expand them at registration so validation and dispatch see exactly the same paths.
function expand(pattern: string) {
  if (!pattern.startsWith("/")) throw new Error(`Invalid route: ${pattern}`);
  const segments: SegmentMatcher[] = pattern.split("/").slice(1).map((segment, i, all) => {
    if (/^[\w-]+$/.test(segment)) return { values: [segment] };
    const match = /^:(\w+)(?:\(([\w-]+(?:\|[\w-]+)*)\)|(\?))?$/.exec(segment);
    if (!match || (match[3] && i !== all.length - 1)) throw new Error(`Invalid route: ${pattern}`);
    return { name: match[1], values: match[2]?.split("|") };
  });
  let paths: string[][] = [[]];
  for (const { values } of segments) {
    paths = paths.flatMap(parts => (values ?? [":"]).map(value => [...parts, value]));
  }
  if (pattern.endsWith("?")) paths.push(...paths.map(parts => parts.slice(0, -1)));
  return paths.map(parts => ({ parts, names: segments.slice(0, parts.length).map(s => s.name) }));
}

export function createRouter<D, C extends RequestContext = RequestContext>(tables: readonly SubRouter<D, C>[]) {
  const routes = tables.flatMap(table => table.flatMap(route => expand(route.pattern).map(path => ({ ...path, route }))));
  const buckets = new Map<number, typeof routes>();
  for (const entry of routes) {
    const { parts, route } = entry;
    const key = parts.length;
    const bucket = buckets.get(key) ?? [];
    for (const earlier of bucket) {
      if (route.method !== "*" && earlier.route.method !== "*" && earlier.route.method !== route.method) continue;
      if (!earlier.parts.every((part, i) => part === ":" || part === parts[i])) continue;
      const duplicate = earlier.route.method === route.method && earlier.parts.every((part, i) => part === parts[i]);
      throw new Error(`${duplicate ? "Duplicate" : "Shadowed"} route: ${route.method} ${route.pattern} after ${earlier.route.pattern}`);
    }
    bucket.push(entry);
    buckets.set(key, bucket);
  }

  return {
    registrations: routes.map(({ route, parts }) => `${route.method} /${parts.join("/")}`),
    dispatch(ctx: C, deps: D) {
      const parts = ctx.url.pathname.split("/").slice(1);
      const bucket = buckets.get(parts.length);
      if (!bucket) return null;
      for (const entry of bucket) {
        const { route, names } = entry;
        if (route.method !== "*" && route.method !== ctx.method) continue;
        if (!entry.parts.every((part, i) => part === ":" ? !!parts[i] : part === parts[i])) continue;
        const params: Record<string, string> = Object.create(null);
        names.forEach((name, i) => { if (name) params[name] = parts[i]!; });
        return route.handle(ctx, deps, params);
      }
      return null;
    },
  };
}
