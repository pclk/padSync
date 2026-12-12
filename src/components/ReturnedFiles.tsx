import { Link } from "react-router";

// What the agent wrote to out/: one quiet link to the dedicated review (owner's answer P-27), where
// each page is accepted or rejected and the files can be downloaded (src/components/ReviewView.tsx).

export function ReturnedFiles({ jobId, notebookId, count }: { jobId: string; notebookId: string; count: number }) {
  return (
    <div className="mt-2">
      <Link to={`/review?job=${encodeURIComponent(jobId)}&notebook=${encodeURIComponent(notebookId)}`} className="btn btn-sm btn-secondary">
        Review AI results ({count})
      </Link>
    </div>
  );
}
