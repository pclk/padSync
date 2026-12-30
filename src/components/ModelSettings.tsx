import { CourseModelPicker } from "./sources/CourseModelPicker";
import { useEffect, useState } from "react";
import * as api from "@/lib/chat-api";
import type { CatalogAccount, DisabledModels } from "@/lib/chat-types";
import {
  fallbackCatalog,
  isModelDisabled,
  readStored,
  setAccountModelsEnabled,
  toggleModelDisabled,
  writeStored,
} from "@/lib/chat-ui";
import { Icon } from "./Icons";
import { Note, SettingsSection } from "./SettingsUI";
import { TaskModelPicker } from "./TaskModelPicker";
import { TASKS, type Task } from "@/lib/task-models";
import { useAccountUsage } from "@/lib/account-usage";
import { UsageBars } from "./UsageMeter";
import { SubagentSettings } from "./SubagentSettings";

/** Settings section for enabling or disabling chat models per provider/account. */
export function ModelSettings() {
  const [catalog, setCatalog] = useState<CatalogAccount[] | null>(null);
  const [disabled, setDisabled] = useState<DisabledModels>(() =>
    readStored("padsync.chat.disabledModels", {}),
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const usage = useAccountUsage();

  useEffect(() => {
    let live = true;
    api
      .getCatalog()
      .then((data) => {
        if (live) setCatalog(data.accounts);
      })
      .catch(() => {});
    api
      .getPrefs()
      .then(({ prefs }) => {
        if (!live) return;
        const next = (prefs["chat.disabledModels"] as DisabledModels | undefined) ?? {};
        setDisabled(next);
        writeStored("padsync.chat.disabledModels", next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const accounts = catalog?.length ? catalog : fallbackCatalog();
  const hasDisabled = Object.values(disabled).some((ids) => ids.length > 0);

  const save = (next: DisabledModels) => {
    const before = disabled;
    setError("");
    setDisabled(next);
    writeStored("padsync.chat.disabledModels", next);
    const payload = Object.keys(next).length ? next : null;
    api.putPref("chat.disabledModels", payload).catch((e: Error) => {
      setDisabled(before);
      writeStored("padsync.chat.disabledModels", before);
      setError(`Could not save model settings: ${e.message}`);
    });
  };

  return (
    <SettingsSection
      id="models"
      description="The exact model each AI job runs on, and which models the pickers offer. Synced across your devices."
      action={
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!hasDisabled}
          onClick={() => save({})}
        >
          Enable all
        </button>
      }
    >
      {(!catalog?.length || error) && (
        <div className="space-y-2">
          {!catalog?.length && (
            <Note>Showing built-in models. Start or restart AI on your Mac to manage its logins and models.</Note>
          )}
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      )}

      {/* Every AI job outside the chat, and the exact model it runs on (src/lib/task-models.ts). */}
      <div className="mb-4 rounded-xl border border-slate-200" data-ai-jobs>
        <div className="border-b border-slate-100 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Model for each AI job</div>
        <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-100 px-3 py-2">
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-slate-800">Chat</span>
            <span className="block text-xs text-slate-500">Also dialogue mode, prompts and the cards chat: picked in the chat box, per chat</span>
          </span>
        </div>
        {(Object.keys(TASKS) as Task[]).map((t) => (
          <div key={t} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-100 px-3 py-2 last:border-b-0">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-slate-800">{TASKS[t].label}</span>
              <span className="block text-xs text-slate-500">{TASKS[t].hint}</span>
            </span>
            {t === "pipeline" ? <CourseModelPicker /> : <TaskModelPicker task={t} showLabel />}
          </div>
        ))}
      </div>

      <SubagentSettings pipeline accounts={accounts} real={!!catalog?.length} disabled={disabled} />
      <SubagentSettings accounts={accounts} real={!!catalog?.length} disabled={disabled} />

      <div className="space-y-2.5">
        {accounts.map((a) => {
          const total = a.models.length;
          const enabledCount = a.models.filter((m) => !isModelDisabled(disabled, a.id, m.id)).length;
          const anyEnabled = enabledCount > 0;
          const open = !!expanded[a.id];
          return (
            <div key={a.id} className="overflow-hidden rounded-xl border border-slate-200">
              <div className="flex min-h-12 items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  aria-expanded={open}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => setExpanded((prev) => ({ ...prev, [a.id]: !prev[a.id] }))}
                >
                  <Icon
                    name="chevronRight"
                    className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-90" : ""}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-slate-800">{a.label}</span>
                    {a.detail && <span className="block truncate text-xs text-slate-400">{a.detail}</span>}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-slate-500">
                    {enabledCount}/{total}
                  </span>
                </button>
                <input
                  type="checkbox"
                  className="switch shrink-0"
                  aria-label={`Enable ${a.label}`}
                  checked={anyEnabled}
                  disabled={!total}
                  onChange={(e) => save(setAccountModelsEnabled(disabled, a, e.target.checked))}
                />
              </div>

              {(() => {
                const u = usage.find((x) => x.account === a.id);
                return u?.windows.length ? (
                  <div className="border-t border-slate-100 px-3 py-2">
                    <UsageBars usage={u} />
                  </div>
                ) : null;
              })()}

              {open && (
                <div className="divide-y divide-slate-100 border-t border-slate-100 px-3 py-1">
                  {a.models.map((m) => {
                    const checked = !isModelDisabled(disabled, a.id, m.id);
                    return (
                      <label
                        key={m.id}
                        className="flex cursor-pointer items-center justify-between gap-3 py-2"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-slate-800">
                            <span className="truncate font-medium">{m.label}</span>
                            {m.badge && (
                              <span className="rounded-full bg-amber-50 px-1.5 text-xs font-medium text-amber-700">
                                {m.badge}
                              </span>
                            )}
                            {m.more && (
                              <span className="text-xs text-slate-400">More</span>
                            )}
                          </span>
                          <span className="block truncate text-xs text-slate-500">
                            {m.description || m.id}
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          className="switch shrink-0"
                          aria-label={`${a.label} ${m.label}`}
                          checked={checked}
                          onChange={(e) =>
                            save(toggleModelDisabled(disabled, a.id, m.id, e.target.checked))
                          }
                        />
                      </label>
                    );
                  })}
                  {!total && (
                    <p className="py-2 text-xs text-slate-400">No models cached yet for this login.</p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}
