// Kept apart from _lib.ts so the backup routes (and the command-line practice server) can stream without loading sign-in code.

/**
 * Turn a producer that pushes bytes into a stream the browser downloads as it is made, so a large zip never has to sit
 * in memory whole. `drain` pauses the producer while the browser is still catching up.
 */
export function pushStream(produce: (push: (chunk: Uint8Array) => void, drain: () => Promise<void>) => Promise<unknown>): ReadableStream<Uint8Array> {
  let wake: (() => void) | null = null;
  let gone = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const push = (chunk: Uint8Array) => { if (gone) throw new Error("download canceled"); if (chunk.length) controller.enqueue(chunk); };
      const drain = () => (gone || (controller.desiredSize ?? 1) > 0 ? Promise.resolve() : new Promise<void>((r) => { wake = r; }));
      produce(push, drain).then(
        () => { if (!gone) controller.close(); },
        (e) => { if (!gone) { console.error(e); controller.error(e); } });
    },
    pull() { wake?.(); wake = null; },
    cancel() { gone = true; wake?.(); wake = null; },
  }, { highWaterMark: 8 * 1024 * 1024, size: (c) => c.byteLength });
}
