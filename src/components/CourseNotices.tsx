"use client";

import Link from "next/link";
import { useEffect } from "react";
import { dismissNotice, useCourseNotices, type CourseNotice } from "@/lib/course-jobs";
import { Icon } from "./Icons";

// Course jobs finish wherever you are (src/lib/course-jobs.ts): a notice says so, on every screen,
// with the way to the result. Bottom left: the notebook's side panel and the chat's composer are on
// the right. Raised above guest mode's banner. Which jobs are running shows on the course itself
// (its folder in the library, its Sources page).

const SHOW_MS = 12_000;

export function CourseNotices() {
  const notices = useCourseNotices();
  if (!notices.length) return null;
  return (
    <div data-no-marquee className="pointer-events-none fixed bottom-[max(3.5rem,env(safe-area-inset-bottom))] left-4 z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2">
      {notices.map((n) => <Notice key={n.id} n={n} />)}
    </div>
  );
}

function Notice({ n }: { n: CourseNotice }) {
  useEffect(() => {
    const t = setTimeout(() => dismissNotice(n.id), SHOW_MS);
    return () => clearTimeout(t);
  }, [n.id]);
  return (
    <div role="status" className="card pointer-events-auto flex w-full items-center gap-2.5 py-2 pl-3 pr-1.5 text-sm shadow-lift">
      <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs ${n.tone === "error" ? "bg-rose-50 text-rose-700" : "bg-emerald-50 text-emerald-700"}`}>
        <Icon name={n.tone === "error" ? "alert" : "tick"} />
      </span>
      <span className="min-w-0 flex-1 break-words text-slate-800">{n.message}</span>
      {n.href && (
        <Link href={n.href} onClick={() => dismissNotice(n.id)} className="btn btn-ghost btn-sm shrink-0 font-semibold !text-brand-700">
          {n.action ?? "Open"}
        </Link>
      )}
      <button onClick={() => dismissNotice(n.id)} aria-label="Dismiss" className="icon-btn h-7 w-7 shrink-0"><Icon name="x" /></button>
    </div>
  );
}
