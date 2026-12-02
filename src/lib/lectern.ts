// Lectern is the lecture library on the Mac (~/Repo/lectern writes it; the padSync bridge serves it, bridge/lectern.ts).
// The bridge opens a Cloudflare tunnel to it and tells padSync the address; /api/lectern hands the Lecture tab that
// address and a ticket, sent with every request (`?k=` for the video, which can't send headers).
// Annotation packs are PDFs with link chips like http://localhost:4747/watch/CS2030S/cs06?t=603&e=file-errors;
// imported into a notebook those links are rasterised away, so the Lecture tab reads them back from the PDF.
import { useEffect, useState } from "react";
import { openPdf } from "./pdf";
import type { PdfPage } from "./pdf-meta";
import type { Library, SearchHit, Source } from "./lectern/types";

export interface LecternHost {
  url: string;
  ticket: string;
  exp: number;
  /** The bridge's token name, e.g. "MacBook bridge". */
  device?: string;
}

/** Renew the ticket this long before it runs out, so a long video never loses it mid-way. */
const RENEW_MS = 60 * 60_000;
let current: { host: LecternHost | null; at: number } | null = null;
let pending: Promise<LecternHost | null> | null = null;
const listeners = new Set<() => void>();

/** Where the Mac's library is reachable now and a ticket for it, or null when no bridge serves it. */
export function lecternHost(force = false): Promise<LecternHost | null> {
  const fresh = current && (current.host ? current.host.exp - Date.now() > RENEW_MS : Date.now() - current.at < 15_000);
  if (!force && fresh) return Promise.resolve(current!.host);
  pending ??= fetch("/api/lectern", { cache: "no-store" })
    .then(async (r) => {
      if (!r.ok) throw new Error(r.status === 401 ? "Sign in to padSync to play lectures." : `padSync answered ${r.status}`);
      const body = (await r.json()) as Partial<LecternHost>;
      const host = body.url && body.ticket && body.exp ? (body as LecternHost) : null;
      const changed = JSON.stringify(host) !== JSON.stringify(current?.host);
      current = { host, at: Date.now() };
      if (changed) listeners.forEach((l) => l());
      return host;
    })
    .finally(() => (pending = null));
  return pending;
}

export type HostState = { status: "loading" } | { status: "offline" } | { status: "error"; error: string } | { status: "ready"; host: LecternHost };

/** The library's address, renewed before the ticket runs out and re-checked while no bridge serves it. */
export function useLecternHost(active: boolean): [HostState, () => void] {
  const [state, setState] = useState<HostState>({ status: "loading" });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = (force = false) => {
      lecternHost(force).then(
        (host) => {
          if (!live) return;
          setState(host ? { status: "ready", host } : { status: "offline" });
          // offline: look again soon, the bridge may be starting; online: renew before the ticket runs out
          timer = setTimeout(() => load(), host ? Math.max(60_000, host.exp - Date.now() - RENEW_MS + 1000) : 20_000);
        },
        (e: Error) => {
          if (!live) return;
          setState({ status: "error", error: e.message });
          timer = setTimeout(() => load(), 30_000);
        },
      );
    };
    load(tries > 0);
    const changed = () => load();
    listeners.add(changed);
    return () => {
      live = false;
      clearTimeout(timer);
      listeners.delete(changed);
    };
  }, [active, tries]);
  return [state, () => setTries((n) => n + 1)];
}

/** A JSON request to the library; a refused ticket is renewed once. */
export async function lecternFetch<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const host = await lecternHost();
  if (!host) throw new Error("The lectures aren't reachable: is the bridge running on your Mac?");
  const r = await fetch(host.url + path, { ...init, headers: { ...init.headers, authorization: `Bearer ${host.ticket}` }, cache: "no-store" });
  if (r.status === 401 && retry) {
    await lecternHost(true);
    return lecternFetch<T>(path, init, false);
  }
  if (!r.ok) throw new Error(`${r.status} ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText}`);
  return r.json() as Promise<T>;
}

const seg = encodeURIComponent;
export const lecternApi = {
  library: () => lecternFetch<Library>("/api/library"),
  source: (m: string, id: string) => lecternFetch<Source>(`/api/source/${seg(m)}/${seg(id)}`),
  search: (q: string) => lecternFetch<(SearchHit & { sourceLabel?: string })[]>(`/api/search?q=${seg(q)}`),
};

/** A recording's video. `q`: height of a lower-quality copy (the bridge falls back to full quality without one). */
export const lecternMedia = (host: LecternHost, m: string, id: string, q?: number) =>
  `${host.url}/media/${seg(m)}/${seg(id)}.mp4?k=${seg(host.ticket)}${q ? `&q=${q}` : ""}`;

/** What a /watch/<module>/<source>?t=..&e=.. link asks to play. */
export interface WatchTarget {
  module: string;
  id: string;
  t?: number;
  example?: string;
}

export function parseWatch(path: string): WatchTarget | null {
  try {
    const u = new URL(path, "http://x");
    const m = u.pathname.match(/^\/watch\/([^/]+)\/([^/]+)$/);
    if (!m) return null;
    const t = u.searchParams.get("t");
    return { module: decodeURIComponent(m[1]), id: decodeURIComponent(m[2]), t: t != null && Number.isFinite(Number(t)) ? Number(t) : undefined, example: u.searchParams.get("e") ?? undefined };
  } catch {
    return null;
  }
}

export interface LecternLink {
  /** /watch/<module>/<source>?t=..&e=.. */
  path: string;
  /** the chip's text, e.g. "▶ L04 slide 5 What can go wrong… Lecture 31-08 · 10:03" */
  label: string;
  /** top of the chip as a fraction of the page height, for ordering */
  top: number;
}

/** The player path of a Lectern link, whatever host it was written for, or null for any other link. */
export function lecternPath(url: string): string | null {
  try {
    const u = new URL(url);
    return /^\/watch\/[^/]+\/[^/]+$/.test(u.pathname) ? u.pathname + u.search : null;
  } catch {
    return null;
  }
}

/** Lectern clips in a padSync HTML page's section (the pipeline's lecture quotes carry
 *  data-watch="/watch/…", bridge/pages.ts), in page order. */
export function htmlLecternLinks(body: string): LecternLink[] {
  const tpl = document.createElement("template");
  tpl.innerHTML = body;
  const all = [...tpl.content.querySelectorAll("[data-watch]")];
  const seen = new Set<string>();
  return all.flatMap((a, i): LecternLink[] => {
    const path = lecternPath(new URL(a.getAttribute("data-watch") ?? "", "http://lectern").href);
    if (!path || seen.has(path)) return [];
    seen.add(path);
    return [{ path, label: (a.textContent ?? "").replace(/\s+/g, " ").trim() || path, top: i / Math.max(1, all.length) }];
  });
}

const links = new Map<string, Promise<LecternLink[]>>();

/** Lectern links on one PDF page, top to bottom (cached per page). */
export function pdfLecternLinks(page: Pick<PdfPage, "documentId" | "page">): Promise<LecternLink[]> {
  const key = `${page.documentId}:${page.page}`;
  let task = links.get(key);
  if (!task) {
    task = (async () => {
      const doc = await openPdf(page.documentId);
      const p = await doc.getPage(page.page);
      const [, , , height] = p.view;
      const [annotations, content] = await Promise.all([p.getAnnotations(), p.getTextContent()]);
      const text = content.items.flatMap((i) => ("str" in i && "transform" in i ? [{ s: i.str, x: i.transform[4] as number, y: i.transform[5] as number }] : []));
      return annotations.flatMap((a): LecternLink[] => {
        const path = a.subtype === "Link" && typeof a.url === "string" ? lecternPath(a.url) : null;
        if (!path) return [];
        const [x0, y0, x1, y1] = a.rect as number[];
        // the chip's own words, read back from the text under its rectangle
        const label = text.filter((t) => t.x >= x0 - 1 && t.x <= x1 && t.y >= y0 - 1 && t.y <= y1).map((t) => t.s).join(" ").replace(/\s+/g, " ").trim();
        return [{ path, label: label || path, top: 1 - y1 / height }];
      }).sort((a, b) => a.top - b.top);
    })();
    links.set(key, task);
    task.catch(() => links.delete(key));
  }
  return task;
}
