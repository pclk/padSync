import { afterEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  canUseMacNative,
  nativeCachePdf,
  nativeExportSheetsPdf,
  nativeExportVectorPdf,
  nativeExtractPdf,
  nativeRenderPdfPage,
  nativeRenderSectionPng,
  resetMacNativeCache,
} from "@/lib/mac-native";
import { isPureQuartzSection } from "@/lib/export";
import { pdfDocumentOptions } from "@/lib/pdf";
import { sheetsPdf } from "@/lib/print-sheets";
import type { SectionEntity } from "@/lib/types";

function installMacWindow(nativeReply?: (msg: Record<string, unknown>) => Promise<unknown> | unknown) {
  const postMessage = vi.fn(async (msg: unknown) => (nativeReply ? nativeReply(msg as Record<string, unknown>) : null));
  (globalThis as unknown as { window: unknown }).window = {
    padsyncMac: { version: 1, awake: true },
    webkit: {
      messageHandlers: {
        padsyncMac: { postMessage: vi.fn() },
        ...(nativeReply ? { padsyncMacNative: { postMessage } } : {}),
      },
    },
  };
  return postMessage;
}

afterEach(() => {
  resetMacNativeCache();
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe("mac-native bridge", () => {
  it("stays disabled in plain browser tabs", async () => {
    expect(canUseMacNative()).toBe(false);
    expect(await nativeExtractPdf(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(await nativeCachePdf("doc-1", new Uint8Array([1, 2, 3]))).toBe(false);
    expect(await nativeRenderPdfPage("doc-1", 1, 1376, 1948, 1)).toBeNull();
    expect(await nativeExportVectorPdf([])).toBeNull();
    expect(await nativeExportSheetsPdf(["<p>Hi</p>"], 794, 1123, 53, "")).toBeNull();
  });

  it("round-trips binary buffers through chunked base64", () => {
    const buf = new Uint8Array(70_000);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31) & 0xff;
    const decoded = base64ToBytes(bytesToBase64(buf));
    expect(decoded).toEqual(buf);
  });

  it("routes extractPdf, cachePdf, renderPdfPage, exportVectorPdf and renderSectionPng to padsyncMacNative", async () => {
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const spy = installMacWindow((msg) => {
      switch (msg.op) {
        case "extractPdf":
          return { sha256: "abc123", pages: [{ width: 612, height: 792, text: "Hello PDF" }], preview: "data:image/jpeg;base64,AA==" };
        case "cachePdf":
          return { ok: true };
        case "renderPdfPage":
          return { dataBase64: bytesToBase64(pngBytes), mime: "image/png", width: 1376, height: 1948 };
        case "exportVectorPdf":
        case "exportSheetsPdf":
          return { pdfBase64: bytesToBase64(pdfBytes) };
        case "renderSectionPng":
          return { pngBase64: bytesToBase64(pngBytes) };
        default:
          return null;
      }
    });

    expect(canUseMacNative()).toBe(true);

    const extracted = await nativeExtractPdf(pdfBytes, { includePreview: true });
    expect(extracted).toEqual({
      sha256: "abc123",
      pages: [{ width: 612, height: 792, text: "Hello PDF" }],
      preview: "data:image/jpeg;base64,AA==",
    });

    // Second cachePdf for same docId short-circuits without re-sending bytes.
    expect(await nativeCachePdf("doc-a", pdfBytes)).toBe(true);
    expect(await nativeCachePdf("doc-a", pdfBytes)).toBe(true);
    expect(spy.mock.calls.filter(([m]) => (m as { op: string }).op === "cachePdf")).toHaveLength(1);

    const page = await nativeRenderPdfPage("doc-a", 1, 1376, 1948, 1);
    expect(page?.bytes).toEqual(pngBytes);

    const vecPdf = await nativeExportVectorPdf([{ width: 1376, height: 1100, strokes: [], texts: [], images: [] }]);
    expect(vecPdf?.type).toBe("application/pdf");
    expect(new Uint8Array(await vecPdf!.arrayBuffer())).toEqual(pdfBytes);

    const png = await nativeRenderSectionPng({ width: 1376, height: 1100, strokes: [], texts: [], images: [] }, 2);
    expect(png?.type).toBe("image/png");
    expect(new Uint8Array(await png!.arrayBuffer())).toEqual(pngBytes);

    const progress = vi.fn();
    const sheetBlob = await sheetsPdf(["<h1>Sheet 1</h1>"], "a4", "h1{}", undefined, { onProgress: progress });
    expect(sheetBlob.type).toBe("application/pdf");
    expect(progress).toHaveBeenCalledWith(1, 1);
  });

  it("falls back cleanly when the native handler throws", async () => {
    installMacWindow(() => {
      throw new Error("native boom");
    });
    expect(await nativeExtractPdf(new Uint8Array([1, 2]))).toBeNull();
    expect(await nativeExportVectorPdf([{ width: 100, height: 100, strokes: [], texts: [], images: [] }])).toBeNull();
  });
});

describe("desktop PDF options & Quartz eligibility", () => {
  it("enables worker rendering on desktop environments", () => {
    const opts = pdfDocumentOptions(new Uint8Array([1, 2, 3]));
    expect("disableWorkerRendering" in opts).toBe(false);
  });

  it("gates pure Quartz sections accurately", () => {
    const base: SectionEntity = {
      id: "s1",
      kind: "section",
      notebookId: "nb1",
      parentId: "",
      hlc: "1",
      deleted: 0,
      dirty: 0,
      data: { order: 1, createdAt: 0, template: "dots", minHeight: 1100, blocks: [] },
    };
    expect(isPureQuartzSection(base)).toBe(true);
    expect(isPureQuartzSection({ ...base, data: { ...base.data, title: "Has title" } })).toBe(false);
    expect(
      isPureQuartzSection({
        ...base,
        data: { ...base.data, title: "Ignored for PDF", pdf: { documentId: "d1", name: "a.pdf", page: 1, height: 1948, text: "" } },
      }),
    ).toBe(true);
    expect(
      isPureQuartzSection({
        ...base,
        data: { ...base.data, blocks: [{ type: "markdown", text: "Hello" }] },
      }),
    ).toBe(false);
    expect(
      isPureQuartzSection({
        ...base,
        data: { ...base.data, html: { body: "<p>Hi</p>", css: "" } },
      }),
    ).toBe(false);
  });
});
