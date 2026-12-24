import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

const Player = lazy(() => import("./CodePractice"));

export interface Practice {
  payload: string;
  title: string;
  language: string;
  concept: string;
  id: string;
  week: number;
}

export function practiceData(code: string, concept?: string): Practice | undefined {
  const payload = code.length < 120000 && /^<!--padsync-practice-v1:([A-Za-z0-9+/=]+)-->/.exec(code)?.[1];
  if (!payload || !concept) return;
  try {
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0))));
    if (data.concept !== concept || !/^[a-f0-9]{32}$/.test(data.id) || typeof data.title !== "string" ||
      !["python", "matlab", "shell"].includes(data.language) || !Array.isArray(data.questions) ||
      !Array.isArray(data.sources) || !Number.isInteger(data.week)) return;
    return { payload, title: data.title, language: data.language, concept, id: data.id, week: data.week };
  } catch { return; }
}

export function CourseTool({ code, title, floating = false, concept, notebookId, courseId, label }: {
  code: string;
  title: string;
  floating?: boolean;
  concept?: string;
  notebookId?: string;
  courseId?: string;
  label?: string;
}) {
  const practice = useMemo(() => practiceData(code, concept), [code, concept]);
  const [open, setOpen] = useState(false);
  const [version, reset] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className={
          floating
            ? "absolute right-3 top-3 z-20 rounded-lg bg-blue-700 px-3 py-2 text-sm text-white"
            : "btn btn-secondary btn-sm"
        }
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        {label ?? (practice ? "Code practice" : "Open activity")}
      </button>
      {createPortal(
        <dialog
          aria-label={title}
          ref={dialog}
          onClose={() => setOpen(false)}
          className="m-auto h-[85dvh] w-[min(94vw,1000px)] rounded-xl bg-white p-4 text-slate-900 shadow-xl backdrop:bg-black/40"
        >
          <div className="flex items-center gap-3 pb-3">
            <strong className="flex-1 truncate">{title}</strong>
            {!practice && <button onClick={() => reset((v) => v + 1)}>Reset</button>}
            <button onClick={() => dialog.current?.close()}>Close</button>
          </div>
          {open && practice && (
            <Suspense fallback={<p>Opening code practice…</p>}>
              <Player key={practice.id} practice={practice} courseId={courseId} notebookId={notebookId} />
            </Suspense>
          )}
          {open && !practice && (
            <iframe
              key={version}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              title={title}
              className="h-[calc(100%-3rem)] w-full border-0"
              srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font:16px/1.5 system-ui}input,button,select{font:inherit}</style>${code}`}
            />
          )}
        </dialog>,
        document.body,
      )}
    </>
  );
}
