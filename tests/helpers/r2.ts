// A small in-memory R2 bucket for testRoom({ FILES: fakeR2() }): objects, multipart uploads,
// ranges and If-None-Match, as much of R2Bucket as worker/src/api/files.ts uses.

type Range = { offset?: number; length?: number; suffix?: number };

export interface FakeR2 {
  objects: Map<string, Uint8Array>;
  uploads: Map<string, { key: string; parts: Map<number, Uint8Array> }>;
  /** Every call, as "method key". */
  calls: string[];
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  head(key: string): Promise<unknown>;
  get(key: string, options?: { range?: Range | Headers; onlyIf?: Headers }): Promise<unknown>;
  delete(key: string): Promise<void>;
  createMultipartUpload(key: string, options?: unknown): Promise<unknown>;
  resumeMultipartUpload(key: string, uploadId: string): unknown;
}

/** Cheap and good enough for tests: the length and a sample of the bytes. */
const etagOf = (bytes: Uint8Array) => {
  let h = 7;
  for (let i = 0; i < bytes.length; i += 4093) h = (h * 31 + bytes[i]) >>> 0;
  return `e${bytes.length}-${h.toString(16)}`;
};

function parseRange(range: Range | Headers | undefined, size: number): Range | undefined {
  if (!(range instanceof Headers)) return range;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.get("range") ?? "");
  if (!m) return undefined;
  if (!m[1]) return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  return { offset, length: (m[2] ? Number(m[2]) + 1 : size) - offset };
}

export function fakeR2(): FakeR2 {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  const calls: string[] = [];
  let nextUpload = 0;
  const meta = (key: string, bytes: Uint8Array) => ({ key, size: bytes.length, etag: etagOf(bytes), httpEtag: `"${etagOf(bytes)}"`, httpMetadata: {}, writeHttpMetadata() {} });
  const upload = (key: string, uploadId: string) => ({
    key, uploadId,
    async uploadPart(n: number, body: ArrayBuffer | Uint8Array) {
      calls.push(`uploadPart ${key} ${n}`);
      const u = uploads.get(uploadId);
      if (!u) throw new Error("NoSuchUpload");
      const bytes = new Uint8Array(body instanceof Uint8Array ? body : new Uint8Array(body));
      u.parts.set(n, bytes);
      return { partNumber: n, etag: etagOf(bytes) };
    },
    async complete(parts: { partNumber: number; etag: string }[]) {
      calls.push(`complete ${key}`);
      const u = uploads.get(uploadId);
      if (!u) throw new Error("NoSuchUpload");
      const chunks = parts.map(p => {
        const b = u.parts.get(p.partNumber);
        if (!b || etagOf(b) !== p.etag) throw new Error("InvalidPart");
        return b;
      });
      const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) { all.set(c, at); at += c.length; }
      objects.set(key, all);
      uploads.delete(uploadId);
      return meta(key, all);
    },
    async abort() {
      calls.push(`abort ${key}`);
      if (!uploads.delete(uploadId)) throw new Error("NoSuchUpload");
    },
  });
  return {
    objects, uploads, calls,
    async put(key, bytes) { calls.push(`put ${key}`); objects.set(key, bytes); return meta(key, bytes); },
    async head(key) {
      calls.push(`head ${key}`);
      const b = objects.get(key);
      return b ? meta(key, b) : null;
    },
    async get(key, options = {}) {
      calls.push(`get ${key}`);
      const b = objects.get(key);
      if (!b) return null;
      const m = meta(key, b);
      if (options.onlyIf?.get("if-none-match") === m.httpEtag) return m;
      const range = parseRange(options.range, b.length);
      const offset = range?.suffix !== undefined ? b.length - range.suffix : range?.offset ?? 0;
      const slice = b.slice(offset, range?.suffix !== undefined ? b.length : range?.length !== undefined ? offset + range.length : b.length);
      return {
        ...m, range,
        body: new Response(slice).body,
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    },
    async delete(key) { calls.push(`delete ${key}`); objects.delete(key); },
    async createMultipartUpload(key) {
      calls.push(`create ${key}`);
      const uploadId = `up${++nextUpload}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return upload(key, uploadId);
    },
    resumeMultipartUpload: (key, uploadId) => upload(key, uploadId),
  };
}
