"use client";

/** How reviews are scheduled: target recall and new cards a day (in the Mac's settings menu and the phone's menu). */
export function ReviewSettingsFields(p: { retention: number; setRetention(v: number): void; newPerDay: number; setNewPerDay(v: number): void }) {
  return (
    <>
      <label className="block">
        <span className="flex justify-between font-medium text-slate-800">Target recall <span className="tabular-nums text-slate-500">{Math.round(p.retention * 100)}%</span></span>
        <input type="range" min={0.8} max={0.97} step={0.01} value={p.retention} onChange={(e) => p.setRetention(Number(e.target.value))} className="w-full" />
        <span className="text-xs text-slate-500">How likely you should still remember a card when it comes back. Higher means more reviews.</span>
      </label>
      <label className="block">
        <span className="font-medium text-slate-800">New cards a day</span>
        <input type="number" inputMode="numeric" min={0} max={500} value={p.newPerDay} onChange={(e) => p.setNewPerDay(Math.max(0, Math.min(500, Math.round(Number(e.target.value) || 0))))} className="ml-2 w-20 rounded-md border border-slate-200 bg-white px-2 py-0.5 tabular-nums" />
      </label>
    </>
  );
}
