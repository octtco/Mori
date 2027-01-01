import { StreamIdleTimeoutError, StreamInterruptedError } from "./http_retry.ts";

function readSseChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined, idleMs: number) {
  signal?.throwIfAborted();
  return new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
    const onAbort = () => fail(signal?.reason);
    const timer = idleMs > 0 ? setTimeout(() => fail(new StreamIdleTimeoutError(idleMs)), idleMs) : undefined;
    const cleanup = () => { if (timer !== undefined) clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    const fail = (err: unknown) => { cleanup(); reject(err); };
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.read().then((res) => { cleanup(); resolve(res); }, (err) => fail(new StreamInterruptedError("Provider stream read failed.", { cause: err })));
  });
}

/** Pure SSE frame parser shared across OpenAI, Anthropic, and Chat Completions adapters. */
export async function* parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal, idleTimeoutMs = 120_000): AsyncGenerator<{ event: string; data: string }, void, unknown> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await readSseChunk(reader, signal, idleTimeoutMs);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (!frame.trim()) continue;
        let event = "message";
        const dataLines: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) yield { event, data: dataLines.join("\n") };
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
