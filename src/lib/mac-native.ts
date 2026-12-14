import { inMacApp } from "./mac-app";

// Native macOS offloads inside padSync.app (mac/PadSyncMac/Web/NativeBridge.swift).
// Every function returns null when running outside the Mac app (browser tab, tests, iOS)
// or if the native call fails, so callers always fall back seamlessly to the web path.

interface NativeBridgeHandler {
  postMessage(message: unknown): Promise<unknown>;
}

interface NativeBridgeWindow {
  webkit?: { messageHandlers?: { padsyncMacNative?: NativeBridgeHandler } };
}

function bridge(): NativeBridgeHandler | undefined {
  if (typeof window === "undefined" || !inMacApp()) return undefined;
  return (window as NativeBridgeWindow).webkit?.messageHandlers?.padsyncMacNative;
}

export async function saveCourseWake(days: { time: string; last: string }[], pending: boolean) {
  return callNative<boolean>({ op: "courseWake", days, pending });
}

/** True when running inside the Mac app with the native PDF/export bridge installed. */
export function canUseMacNative(): boolean {
  return !!bridge();
}

/** Encodes bytes to base64 in chunks so large PDFs never hit argument stack limits. */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Decodes a base64 string into a Uint8Array. */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function callNative<T>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T | null> {
  const h = bridge();
  if (!h) return null;
  signal?.throwIfAborted();
  try {
    const result = (await h.postMessage(payload)) as T | null | undefined;
    signal?.throwIfAborted();
    return result ?? null;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

export interface NativeExtractedPdf {
  sha256: string;
  pages: { width: number; height: number; text: string }[];
  preview?: string;
}

/**
 * Extracts page dimensions, text, SHA-256 digest and an optional page-1 JPEG preview using
 * native macOS PDFKit + CryptoKit across background cores (5-10x faster than pdf.js).
 */
export async function nativeExtractPdf(
  bytes: Uint8Array,
  opts: { includePreview?: boolean; signal?: AbortSignal } = {},
): Promise<NativeExtractedPdf | null> {
  if (!canUseMacNative()) return null;
  const res = await callNative<{
    sha256?: string;
    pages?: { width: number; height: number; text: string }[];
    preview?: string;
  }>(
    {
      op: "extractPdf",
      pdfBase64: bytesToBase64(bytes),
      includePreview: opts.includePreview ?? false,
    },
    opts.signal,
  );
  if (!res || typeof res.sha256 !== "string" || !Array.isArray(res.pages)) return null;
  return { sha256: res.sha256, pages: res.pages, preview: res.preview };
}

const cachedNativeDocs = new Set<string>();

/** Sends a PDF's raw bytes to the Mac app's in-memory PDFKit cache once per documentId. */
export async function nativeCachePdf(documentId: string, bytes: Uint8Array, signal?: AbortSignal): Promise<boolean> {
  if (!canUseMacNative()) return false;
  if (cachedNativeDocs.has(documentId)) return true;
  const res = await callNative<{ ok?: boolean }>(
    { op: "cachePdf", documentId, pdfBase64: bytesToBase64(bytes) },
    signal,
  );
  if (res?.ok) {
    cachedNativeDocs.add(documentId);
    return true;
  }
  return false;
}

/** Releases a cached PDF document from native Swift memory. */
export function nativeForgetPdf(documentId: string): void {
  if (!cachedNativeDocs.delete(documentId)) return;
  void callNative({ op: "forgetPdf", documentId }).catch(() => {});
}

export interface NativeRenderedPage {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

/**
 * Renders one 1-based page from a natively cached PDFDocument using CoreGraphics/PDFKit.
 * Returns null if the document is not cached or native rendering fails.
 */
export async function nativeRenderPdfPage(
  documentId: string,
  page: number,
  width: number,
  height: number,
  scale: number,
  signal?: AbortSignal,
): Promise<NativeRenderedPage | null> {
  if (!canUseMacNative()) return null;
  const res = await callNative<{ dataBase64?: string; mime?: string; width?: number; height?: number }>(
    { op: "renderPdfPage", documentId, page, width, height, scale },
    signal,
  );
  if (!res?.dataBase64) return null;
  return {
    bytes: base64ToBytes(res.dataBase64),
    mime: res.mime ?? "image/png",
    width: res.width ?? Math.ceil(width * scale),
    height: res.height ?? Math.ceil(height * scale),
  };
}

export interface NativeExportStroke {
  tool: string;
  color: string;
  size: number;
  opacity?: number;
  pts: number[];
  input?: string;
}

export interface NativeExportTextBox {
  x: number;
  y: number;
  w: number;
  text: string;
  fontSize: number;
  color: string;
}

export interface NativeExportImage {
  x: number;
  y: number;
  w: number;
  h: number;
  src: string;
}

export interface NativeVectorPageSpec {
  width: number;
  height: number;
  template?: string;
  pdf?: { documentId: string; page: number; pdfWidth: number; height: number };
  strokes: NativeExportStroke[];
  texts: NativeExportTextBox[];
  images: NativeExportImage[];
}

/**
 * Builds a true vector PDF natively using Quartz CGPDFContext + PDFKit for PDF/blank/ink sections.
 * Returns a Blob on success, or null to fall back to the browser raster exporter.
 */
export async function nativeExportVectorPdf(
  pages: NativeVectorPageSpec[],
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (!canUseMacNative() || !pages.length) return null;
  const res = await callNative<{ pdfBase64?: string }>({ op: "exportVectorPdf", pages }, signal);
  if (!res?.pdfBase64) return null;
  const bytes = base64ToBytes(res.pdfBase64);
  return new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
}

/**
 * Renders HTML printable sheets (workbooks, reference sheets) directly into a vector PDF
 * via native WKWebView.pdf + PDFKit merge, avoiding html-to-image JPEG rasterization.
 */
export async function nativeExportSheetsPdf(
  sheets: string[],
  widthPx: number,
  heightPx: number,
  marginPx: number,
  css: string,
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (!canUseMacNative() || !sheets.length) return null;
  const res = await callNative<{ pdfBase64?: string }>(
    { op: "exportSheetsPdf", sheets, widthPx, heightPx, marginPx, css },
    signal,
  );
  if (!res?.pdfBase64) return null;
  const bytes = base64ToBytes(res.pdfBase64);
  return new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
}

/**
 * Renders a PDF-backed or ink section directly to a PNG via CoreGraphics/PDFKit on macOS,
 * avoiding html-to-image + pdf.js for copy-image / crop operations.
 */
export async function nativeRenderSectionPng(
  page: NativeVectorPageSpec,
  scale: number,
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (!canUseMacNative()) return null;
  const res = await callNative<{ pngBase64?: string }>({ op: "renderSectionPng", page, scale }, signal);
  if (!res?.pngBase64) return null;
  const bytes = base64ToBytes(res.pngBase64);
  return new Blob([bytes.buffer as ArrayBuffer], { type: "image/png" });
}

/** For tests: forget tracked natively cached document IDs. */
export function resetMacNativeCache(): void {
  cachedNativeDocs.clear();
}
