import { courseWarnings } from "@/lib/course-warnings";

export function CourseWarnings({ lines }: { lines: readonly string[] }) {
  const { issues, advice, details } = courseWarnings(lines);
  return (
    <div className="min-w-0 space-y-1 text-sm">
      {issues.length > 0 && <p role="alert" className="whitespace-pre-line text-rose-700">{issues.join("\n")}</p>}
      {advice.map(text => <p key={text} className="text-amber-800">{text}</p>)}
      {details.length > 0 && (
        <details>
          <summary className="cursor-pointer text-slate-600">View notes ({details.length})</summary>
          <ul className="mt-1 max-h-52 space-y-2 overflow-y-auto text-slate-700">
            {details.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
