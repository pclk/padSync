// A small ZIP reader for EPUB import: the central directory, stored and deflated entries, nothing
// else (no ZIP64, no encryption). Inflating uses the platform's DecompressionStream, so it works
// in Safari, Chrome and Node alike without a dependency.

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  /** Offset of the entry's local header. */
  offset: number;
}

const EOCD = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;

export class ZipReader {
  readonly entries = new Map<string, ZipEntry>();
  private view: DataView;

  constructor(private bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The end-of-central-directory record is in the last 64 KiB + 22 bytes (after any comment).
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
      if (this.view.getUint32(i, true) === EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("Not a ZIP file");
    const count = this.view.getUint16(eocd + 10, true);
    let at = this.view.getUint32(eocd + 16, true);
    const names = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (at + 46 > bytes.length || this.view.getUint32(at, true) !== CENTRAL) throw new Error("Damaged ZIP directory");
      const flags = this.view.getUint16(at + 8, true);
      const nameLen = this.view.getUint16(at + 28, true), extraLen = this.view.getUint16(at + 30, true), commentLen = this.view.getUint16(at + 32, true);
      const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLen));
      if (flags & 1) throw new Error("This EPUB is encrypted");
      this.entries.set(name, {
        name,
        method: this.view.getUint16(at + 10, true),
        compressedSize: this.view.getUint32(at + 20, true),
        size: this.view.getUint32(at + 24, true),
        offset: this.view.getUint32(at + 42, true),
      });
      at += 46 + nameLen + extraLen + commentLen;
    }
  }

  has(name: string) {
    return this.entries.has(name);
  }

  async bytesOf(name: string): Promise<Uint8Array> {
    const e = this.entries.get(name);
    if (!e) throw new Error(`Missing ${name}`);
    if (this.view.getUint32(e.offset, true) !== LOCAL) throw new Error(`Damaged entry ${name}`);
    const start = e.offset + 30 + this.view.getUint16(e.offset + 26, true) + this.view.getUint16(e.offset + 28, true);
    const raw = this.bytes.subarray(start, start + e.compressedSize);
    if (e.method === 0) return raw;
    if (e.method !== 8) throw new Error(`Unsupported compression in ${name}`);
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async text(name: string) {
    return new TextDecoder().decode(await this.bytesOf(name));
  }
}
