// A fingerprint owns one on-disk text/units/figure cache, including on retries.
export async function readSources<T extends { fingerprint: string }>(
  files: T[], readers: number | undefined, work: (file: T) => Promise<void>, signal?: AbortSignal,
) {
  const count = Number.isInteger(readers) ? Math.min(3, Math.max(1, readers!)) : 2;
  const pending = [...files];
  const busy = new Set<string>();
  let stopped = false;
  let error: unknown;
  const worker = async () => {
    while (!stopped && pending.length) {
      const index = pending.findIndex(s => !busy.has(s.fingerprint));
      // If only duplicates remain, their current owners will take them.
      if (index < 0) return;
      const [file] = pending.splice(index, 1);
      busy.add(file.fingerprint);
      try {
        signal?.throwIfAborted();
        await work(file);
      } catch (e) {
        if (!stopped) error = e;
        stopped = true;
      } finally {
        busy.delete(file.fingerprint);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(count, files.length) }, worker));
  if (stopped) throw error;
  signal?.throwIfAborted();
}

/** One FIFO budget across all files, including their nested OCR batches. */
export function callPool(capacity: number) {
  const queue: (() => void)[] = [];
  let active = 0;
  return async function run<T>(work: () => Promise<T>) {
    if (active >= capacity) await new Promise<void>(resolve => queue.push(resolve));
    else active++;
    try { return await work(); }
    finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}
