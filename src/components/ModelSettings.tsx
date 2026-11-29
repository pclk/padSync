"use client";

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

/** Settings section for enabling or disabling chat models per provider/account. */
export function ModelSettings() {
  const [catalog, setCatalog] = useState<CatalogAccount[] | null>(null);
  const [disabled, setDisabled] = useState<DisabledModels>(() =>
    readStored("padsync.chat.disabledModels", {}),
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");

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
    <section id="models" className="card mb-5 scroll-mt-4 space-y-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Chat models</h2>
          <p className="mt-1 text-xs text-slate-500">
            Enable or disable models from each provider in the chat model picker. Synced across your devices.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm shrink-0"
          disabled={!hasDisabled}
          onClick={() => save({})}
        >
          Enable all
        </button>
      </div>

      {!catalog?.length && (
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
          Showing built-in models. Start or restart the Mac bridge to manage your local logins and models.
        </p>
      )}

      {error && <p className="text-xs text-rose-700">{error}</p>}

      <div className="space-y-2.5">
        {accounts.map((a) => {
          const total = a.models.length;
          const enabledCount = a.models.filter((m) => !isModelDisabled(disabled, a.id, m.id)).length;
          const anyEnabled = enabledCount > 0;
          const open = !!expanded[a.id];
          return (
            <div key={a.id} className="rounded-xl border border-slate-200">
              <div className="flex items-center gap-2 px-3 py-2.5">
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
                              <span className="rounded-full bg-amber-50 px-1.5 text-[10px] font-medium text-amber-700">
                                {m.badge}
                              </span>
                            )}
                            {m.more && (
                              <span className="text-[10px] text-slate-400">More</span>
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
    </section>
  );
}
