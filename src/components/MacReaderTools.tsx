import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { parseAnchor } from "@/lib/citations";
import { writePosition } from "@/lib/position";
import { resolveSessionRestore, stashRestore, type StudySessionData } from "@/lib/study-session";
import { CitationViewer } from "./CitationViewer";
import PdfImport from "./PdfImport";
import { sessionLookups } from "./ResumeBanner";

// The native reader passes a single reference or session in the fragment, which stays off the server.
export default function MacReaderTools() {
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [reference, setReference] = useState(false);
  const value = useMemo(() => {
    try {
      return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(hash.slice(1)), c => c.charCodeAt(0))));
    } catch { return null; }
  }, [hash]);
  const session = new URLSearchParams(search).get("show") === "session";
  const anchor = useMemo(() => parseAnchor(value), [value]);
  useEffect(() => {
    if (!session || typeof value?.notebookId !== "string") return;
    let active = true;
    void resolveSessionRestore(value as StudySessionData, sessionLookups).then(r => {
      if (!active) return;
      if (!r.notebookId) return setError("This notebook is unavailable here. Check sync and try Resume again.");
      if (r.sectionId) writePosition(r.notebookId, {sectionId: r.sectionId, offsetY: r.offsetY});
      stashRestore(r);
      navigate("/notebook?id=" + encodeURIComponent(r.notebookId), { replace: true });
    }).catch(() => { if (active) setError("Couldn’t restore this session. Check the connection and try again."); });
    return () => { active = false; };
  }, [session, value, navigate]);
  const params = new URLSearchParams(search);
  if (params.get("show") === "import") return (
    <section className="mx-auto max-w-3xl space-y-4 p-8">
      <h1 className="text-lg font-semibold">Import to {params.get("name") || "Library"}</h1>
      <p className="text-sm text-slate-600">EPUBs go to Books. Local only keeps the original PDF in this Mac’s web editor. Notebook entries, HTML pages and book content still sync when signed in.</p>
      <PdfImport key={search} folderId={params.get("folder") ?? ""} transfer={params.get("transfer") ?? undefined} />
    </section>
  );
  if (session) return <p role="status" className="p-6">{error || (value?.notebookId ? "Opening your session…" : "This session is incomplete.")}</p>;
  if (!anchor) return <p role="alert" className="p-6">This reference has no usable source location.</p>;
  if (reference) return <div className="space-y-3 p-6"><h2>{anchor.label}</h2><p>{anchor.quote}</p>
    <button className="btn btn-secondary" onClick={() => setReference(false)}>Show source</button></div>;
  return <CitationViewer anchor={anchor} backLabel="Reference" onBack={() => setReference(true)} />;
}
