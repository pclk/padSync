import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { courseNotebooks } from "@/lib/sources";
import type { SectionEntity } from "@/lib/types";
import { CourseTool, practiceData } from "./CourseTool";

export function CodePracticeList({ courseId }: { courseId: string }) {
  const items = useLiveQuery(async () => {
    const books = await courseNotebooks(courseId);
    if (!books.length) return [];
    const rows = (await db.entities
      .where("[notebookId+kind]")
      .anyOf(books.map((n) => [n.id, "section"]))
      .filter((s) => !s.deleted && !!(s as SectionEntity).data.html?.tool)
      .toArray()) as SectionEntity[];
    return rows
      .flatMap((s) => {
        const html = s.data.html;
        if (!html?.tool || s.data.orphaned) return [];
        const data = practiceData(html.tool, html.concept);
        return data ? [{ ...data, code: html.tool, key: s.id }] : [];
      })
      .sort((a, b) => a.week - b.week);
  }, [courseId]);
  if (!items?.length) return null;
  return (
    <section className="my-4">
      <h2 className="mb-2 text-sm font-semibold">Code practice</h2>
      <div className="flex flex-wrap gap-2">
        {items.map((item) => (
          <CourseTool
            key={item.key}
            code={item.code}
            title={item.title}
            concept={item.concept}
            courseId={courseId}
            label={`Week ${item.week} · ${item.title}`}
          />
        ))}
      </div>
    </section>
  );
}
