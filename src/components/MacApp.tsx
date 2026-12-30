import { useEffect, useRef, useState } from "react";
import { activitiesOnly } from "../../bridge/course-workflow";
import { useLiveQuery } from "dexie-react-hooks";
import { liveCards } from "@/lib/cards";
import { macMaterials } from "@/lib/mac-materials";
import { liveModels, processingCatalog, runModelName } from "@/lib/mac-processing";
import { useCourseJobs } from "@/lib/course-jobs";
import { postToMac, cardsNotice, cardsWaiting, notifyMac, setMacBadge } from "@/lib/mac-app";

/** Inside the Mac app only (AppShell mounts it there): the Dock badge counts the cards waiting for
 *  approval, and new ones arriving while nobody looks are a notification (lib/mac-app.ts). */
export function MacApp() {
  useEffect(() => {
    const host = window as Window & { padsyncMaterials?: typeof macMaterials };
    host.padsyncMaterials = Object.assign(macMaterials, {
      processFiles: true, courseModels: true, courseRequests: true, courseFileSelection: true, lessonActivities: true, importSources: true,
    });
    return () => { delete host.padsyncMaterials; };
  }, []);
  const jobs = useCourseJobs();
  const [models, setModels] = useState<ReturnType<typeof liveModels>>([]);
  const calling = jobs.some((j) => j.activity?.model);
  useEffect(() => {
    if (calling) void processingCatalog().then((catalog) => setModels(liveModels(catalog)));
  }, [calling]);
  useEffect(() => {
    postToMac({ type: "courseJobs", jobs: jobs.map(({ id, courseId, kind, change, outputs, status, fraction, routing, activity }) => ({
      id, courseId, kind, change: activitiesOnly(outputs) ? "activities" : change, status, routing,
      activity: activity && { ...activity, model: runModelName(models, activity.model) },
      done: fraction?.done, total: fraction?.total, stage: fraction?.stage,
    })) });
  }, [jobs, models]);
  const waiting = useLiveQuery(async () => cardsWaiting(await liveCards()), []);
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (waiting === undefined) return;
    setMacBadge(waiting);
    const notice = cardsNotice(before.current, waiting);
    if (notice) notifyMac(notice);
    before.current = waiting;
  }, [waiting]);
  return null;
}
