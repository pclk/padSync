import { AUTO_SPACE_KEY } from "@/lib/lesson-spacing";
import { setGuest } from "@/lib/guest";
import { Link } from "react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { deviceId, deviceKind } from "@/lib/db";
import { deviceName } from "@/lib/device-name";
import { useStoredState, useSyncStatus } from "@/lib/hooks";
import { DEFAULT_FOLLOW_IDLE_MS, FOLLOW_IDLE_CHOICES, FOLLOW_IDLE_KEY } from "@/lib/follow-settings";
import { lecternHost, type LecternHost } from "@/lib/lectern";
import { useGestureBindings, useGestureTuning, useShowCopyButtons, useSyncDebug, useThemePreference } from "@/lib/settings";
import { DEFAULT_GESTURES, DEFAULT_TUNING, GESTURES, TUNING_RANGES, actionsFor, type GestureAction } from "@/lib/touch-gestures";
import { THEME_PREFERENCES } from "@/lib/theme";
import { requestSync, resetCursor, stopSync, type SyncStatus } from "@/lib/sync";
import { SyncTimingSettings } from "./SyncTimingSettings";
import { DeviceTokens } from "./DeviceTokens";
import { Icon } from "./Icons";
import { LassoSettingsPanel } from "./LassoSettingsPanel";
import { ModelSettings } from "./ModelSettings";
import { InfoList, Note, SETTINGS_SECTIONS, SectionIcon, SettingRow, SettingsSection, StatusPill, type SectionId } from "./SettingsUI";

interface Status {
  /** Guest mode (lib/guest.ts): signed-in screens open, kept in this browser. */
  guest?: boolean;
  db: boolean;
  auth: boolean;
  authed: boolean;
  login: string | null;
  allowed: string;
  canvas: { configured: boolean; expiresAt: string | null };
}

interface CanvasCheck {
  ok: boolean;
  name?: string;
  error?: string;
}

// The sections that need a signed-in account; the others always show.
const SIGNED_IN_ONLY: SectionId[] = ["models", "performance", "bridge"];

/** Sections visible for the current account status: signed-in-only sections stay hidden in guest mode. */
export function visibleSettingsSections(status: Pick<Status, "authed" | "guest"> | null) {
  const signedIn = Boolean(status?.authed && !status.guest);
  return SETTINGS_SECTIONS.filter((s) => signedIn || !SIGNED_IN_ONLY.includes(s.id));
}

export default function SettingsView() {
  const [status, setStatus] = useState<Status | null>(null);

  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    if (status?.authed && !status.guest) requestSync(0);
  }, [status?.authed, status?.guest]);

  const shown = visibleSettingsSections(status);
  const groups = [...new Set(shown.map((s) => s.group))].map((group) => ({ group, sections: shown.filter((s) => s.group === group) }));
  const active = useActiveSection(shown.map((s) => s.id));

  // A link such as /settings#models lands before the signed-in sections exist: jump once they do.
  const jumped = useRef("");
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!status || !id || jumped.current === id) return;
    const element = document.getElementById(id);
    if (element) { jumped.current = id; element.scrollIntoView(); }
  });

  const body: Record<SectionId, React.ReactNode> = {
    account: <AccountSettings status={status} />,
    appearance: <AppearanceSettings />,
    notebook: <NotebookSettings />,
    gestures: <GestureSettings />,
    lasso: (
      <SettingsSection id="lasso" description="How the lasso picks strokes, and the circle of actions over a selection.">
        <div>
          <LassoSettingsPanel ipad={deviceKind() === "ipad"} />
        </div>
      </SettingsSection>
    ),
    models: <ModelSettings />,
    performance: <SyncTimingSettings />,
    bridge: <DeviceTokens />,
    canvas: <CanvasSettings status={status} />,
    troubleshooting: <TroubleshootingSettings />,
  };

  return (
    <main className="text-sm md:grid md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[16rem_minmax(0,1fr)]">
      <SideNav groups={groups} active={active} />
      <div className="min-w-0 px-4 pb-24 pt-4 sm:px-8 md:pt-8">
        <Link to="/" className="btn btn-ghost -ml-2 px-2 md:hidden pointer-coarse:min-h-11"><Icon name="back" className="text-lg" />Library</Link>
        <ChipNav sections={shown} active={active} />
        <div className="mx-auto max-w-3xl space-y-8">
          <h1 className="workspace-title text-slate-900">Settings</h1>
          {groups.map(({ group, sections }) => (
            <div key={group} className="space-y-4">
              <p className="px-1 section-label">{group}</p>
              {sections.map((s) => <div key={s.id}>{body[s.id]}</div>)}
            </div>
          ))}
        </div>
      </div>
    </main>
  );
}

type Shown = (typeof SETTINGS_SECTIONS)[number];

/** The section the reader is in: the last one whose top has passed the top of the window, or the
 *  last section once the page is scrolled to the end (it may be too short to reach the top). */
function useActiveSection(ids: SectionId[]) {
  const [active, setActive] = useState<SectionId>(ids[0]);
  const key = ids.join(" ");
  useEffect(() => {
    const list = key.split(" ") as SectionId[];
    let frame = 0;
    const update = () => {
      frame = 0;
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      let current = list[0];
      for (const id of list) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 120) current = id;
      }
      setActive(atEnd ? list[list.length - 1] : current);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [key]);
  return active;
}

function jumpTo(e: React.MouseEvent, id: SectionId) {
  e.preventDefault();
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  history.replaceState(null, "", `#${id}`);
}

/** The table of contents beside the sections, on an iPad or a wider window. */
function SideNav({ groups, active }: { groups: { group: string; sections: Shown[] }[]; active: SectionId }) {
  return (
    <nav aria-label="Settings sections" className="workspace-nav sticky top-0 hidden h-dvh self-start overflow-y-auto px-3 py-5 md:block">
      <Link to="/" className="btn btn-ghost mb-6 px-2 pointer-coarse:min-h-11"><Icon name="back" className="text-lg" />Library</Link>
      {groups.map(({ group, sections }) => (
        <div key={group} className="mb-5">
          <p className="mb-1.5 px-2.5 section-label">{group}</p>
          <ul className="space-y-0.5">
            {sections.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  onClick={(e) => jumpTo(e, s.id)}
                  aria-current={active === s.id ? "location" : undefined}
                  className="flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 aria-[current]:bg-slate-200/70 aria-[current]:font-medium aria-[current]:text-slate-900"
                >
                  <SectionIcon id={s.id} className="size-5 bg-transparent! text-base text-inherit!" />
                  <span className="truncate">{s.title}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** On a phone-width window: a row of chips that sticks to the top and follows the reader. */
function ChipNav({ sections, active }: { sections: Shown[]; active: SectionId }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = row.current?.querySelector<HTMLElement>(`[data-id="${active}"]`);
    if (el && row.current) row.current.scrollTo({ left: el.offsetLeft - row.current.clientWidth / 2 + el.offsetWidth / 2, behavior: "smooth" });
  }, [active]);
  return (
    <nav aria-label="Settings sections" className="sticky top-0 z-20 -mx-4 mb-6 bg-[color-mix(in_srgb,var(--chrome-bg)_88%,transparent)] py-2 backdrop-blur-md sm:-mx-8 md:hidden">
      <div ref={row} className="flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] sm:px-8">
        {sections.map((s) => (
          <a
            key={s.id}
            data-id={s.id}
            href={`#${s.id}`}
            onClick={(e) => jumpTo(e, s.id)}
            aria-current={active === s.id ? "location" : undefined}
            className="shrink-0 whitespace-nowrap rounded-full border border-slate-200 bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors aria-[current]:border-transparent aria-[current]:bg-slate-900 aria-[current]:text-[var(--surface)]"
          >
            {s.title}
          </a>
        ))}
      </div>
    </nav>
  );
}

const SYNC_LABELS: Record<SyncStatus, [string, "ok" | "busy" | "warn" | "off"]> = {
  idle: ["Idle", "off"],
  syncing: ["Syncing…", "busy"],
  synced: ["Up to date", "ok"],
  offline: ["Offline", "off"],
  "local-only": ["This device only", "off"],
  "needs-login": ["Signed out", "warn"],
  error: ["Sync error", "warn"],
};

export function AccountSettings({ status }: { status: Status | null }) {
  const sync = useSyncStatus();
  const [authError] = useState(() => new URLSearchParams(window.location.search).get("auth_error"));
  const [label, tone] = SYNC_LABELS[sync.status];

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    stopSync();
    window.location.reload();
  };

  return (
    <SettingsSection id="account" description="Sign in to keep notebooks in step across your iPad and Mac.">
      <div className="space-y-2">
        {status && !status.auth ? (
          <p className="text-slate-600">
            Set <code>GITHUB_CLIENT_ID</code>, <code>GITHUB_CLIENT_SECRET</code> and <code>SESSION_SECRET</code> on the Cloudflare Worker to enable sync.
          </p>
        ) : status?.guest ? (
          <div className="flex flex-wrap items-center gap-3.5" data-guest-account>
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-amber-100 text-lg text-amber-700"><Icon name="user" /></span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-slate-900">Guest</span>
              <span className="block text-xs text-slate-500">Every screen opens, but nothing syncs and nothing leaves this browser. Notebooks made here stay in guest mode; asking the AI or the Mac needs an account.</span>
            </span>
            <button className="btn btn-secondary shrink-0" onClick={() => setGuest(false)}>Leave guest mode</button>
          </div>
        ) : status?.authed ? (
          <div className="flex items-center gap-3.5">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-brand-100 text-base font-semibold uppercase text-brand-700">{status.login?.[0] ?? "?"}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold text-slate-900">@{status.login}</span>
              <span className="block text-xs text-slate-500">Signed in with GitHub</span>
            </span>
            <button className="btn btn-secondary" onClick={logout}>Sign out</button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3.5">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-slate-100 text-lg text-slate-400"><Icon name="user" /></span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-slate-900">Not signed in</span>
              <span className="block text-xs text-slate-500">Sign in to sync notebooks between devices.</span>
            </span>
            <a href="/api/auth/github?next=/settings" className="btn btn-primary shrink-0">Sign in with GitHub</a>
            <button className="btn btn-secondary shrink-0" onClick={() => setGuest(true)} title="Open every screen without an account, kept in this browser only">Continue as guest</button>
          </div>
        )}
        {authError && <p className="text-rose-700">{authError}</p>}
      </div>
      <div className="touch-tools space-y-4">
        {/* Signed out, there's nothing to sync or re-download (M-196). */}
        {!status?.guest && status?.authed && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <StatusPill tone={tone}>{label}</StatusPill>
              <span className="text-xs text-slate-500">{sync.lastSyncedAt ? `Last synced ${new Date(sync.lastSyncedAt).toLocaleTimeString()}` : "Not synced yet"}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn btn-secondary btn-sm" onClick={() => requestSync(0)}><Icon name="refresh" />Sync now</button>
              <button className="btn btn-ghost btn-sm" onClick={() => resetCursor()} title="Fetch every notebook from the server again"><Icon name="download" />Re-download everything</button>
            </div>
          </div>
        )}
        {status?.authed && <SignedInDevices />}
        <InfoList
          items={[
            ...(!status?.guest ? [["Server", status ? (status.db ? "Connected" : "Not configured") : "Unreachable"] as [string, React.ReactNode]] : []),
            ["This device", deviceName()],
          ]}
        />
      </div>
    </SettingsSection>
  );
}

type NativeSessionView = { id: string; label: string; createdAt: string; lastUsedAt: string; expiresAt: string; revokedAt: string | null };

/**
 * The iPads and iPhones signed in with the native app (native app plan 2.3): a lost one is
 * signed out from here. Its socket closes at once; download links it already had stay valid for
 * their few minutes, nothing new is issued.
 */
async function fetchSessions(): Promise<{ sessions: NativeSessionView[]; at: number } | null> {
  try {
    const r = await fetch("/api/auth/native/sessions", { cache: "no-store" });
    if (!r.ok) return null;
    return { sessions: ((await r.json()) as { sessions: NativeSessionView[] }).sessions, at: Date.now() };
  } catch {
    return null;
  }
}

export function SignedInDevices() {
  const [list, setList] = useState<{ sessions: NativeSessionView[]; at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const got = await fetchSessions();
    if (got) setList(got);
    setError(got ? null : "Couldn't load signed-in devices.");
  }, []);
  useEffect(() => {
    let live = true;
    void fetchSessions().then((got) => {
      if (!live) return;
      if (got) setList(got);
      else setError("Couldn't load signed-in devices.");
    });
    return () => void (live = false);
  }, []);
  const sessions = list?.sessions ?? null;
  const revoke = async (s: NativeSessionView) => {
    if (!window.confirm(`Sign out “${s.label}”? It keeps its notebooks but stops syncing until it signs in again.`)) return;
    const r = await fetch("/api/auth/native/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: s.id }) });
    if (!r.ok) setError("Couldn't sign that device out.");
    await load();
  };
  const live = (sessions ?? []).filter((s) => !s.revokedAt && Date.parse(s.expiresAt) > (list?.at ?? 0));
  return (
    <div id="devices" className="space-y-2" data-signed-in-devices>
      <h3 className="text-sm font-semibold text-slate-900">Signed-in iPads and iPhones</h3>
      {error && <p className="text-sm text-rose-700">{error}</p>}
      {sessions && !live.length && <p className="text-sm text-slate-500">None. The padSync app signs in from its Settings.</p>}
      <ul className="divide-y divide-slate-100">
        {live.map((s) => (
          <li key={s.id} className="flex items-center gap-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-slate-900">{s.label}</span>
              <span className="block text-xs text-slate-500">Last used {new Date(s.lastUsedAt).toLocaleString()} · signed in until {new Date(s.expiresAt).toLocaleDateString()}</span>
            </span>
            <button className="btn btn-secondary btn-sm" onClick={() => void revoke(s)}>Sign out</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const THEME_LABELS = { system: "System", light: "Light", dark: "Dark" } as const;

function AppearanceSettings() {
  const [theme, setTheme] = useThemePreference();
  return (
    <SettingsSection id="appearance" description="How padSync looks on this device.">
      <SettingRow title="Theme" hint={<>Pages stay light so ink colours stay true.</>}>
        <div className="segmented shrink-0" role="group" aria-label="Theme">
          {THEME_PREFERENCES.map((t) => <button key={t} type="button" aria-pressed={theme === t} onClick={() => setTheme(t)}>{THEME_LABELS[t]}</button>)}
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

function NotebookSettings() {
  const [showCopy, setShowCopy] = useShowCopyButtons();
  const [followIdle, setFollowIdle] = useStoredState<number>(FOLLOW_IDLE_KEY, DEFAULT_FOLLOW_IDLE_MS);
  return (
    <SettingsSection id="notebook" description="The side panel beside your pages, and following the iPad.">
      <SettingRow title="Return to iPad view after" hint={<>After you scroll, click or type here, following waits this long. How quickly it keeps up is <Link to="/settings#performance" className="underline">Scroll follow</Link>. This device only.</>}>
        <div className="segmented shrink-0" role="radiogroup" aria-label="Return to iPad view after">
          {FOLLOW_IDLE_CHOICES.map(([ms, label]) => (
            <button key={ms} type="button" role="radio" aria-checked={followIdle === ms} onClick={() => setFollowIdle(ms)}>{label}</button>
          ))}
        </div>
      </SettingRow>
      <SettingRow label title="Show copy buttons" hint={<>&ldquo;Copy as image&rdquo; and &ldquo;Copy question text&rdquo; in the side panel, for pasting into a chat by hand. You don&rsquo;t need these to ask AI on your Mac.</>}>
        <input type="checkbox" className="switch" checked={showCopy} onChange={(e) => setShowCopy(e.target.checked)} />
      </SettingRow>
      <LecturesRow />
    </SettingsSection>
  );
}

/** Whether the Lecture tab can reach the lecture library the bridge serves from the Mac (bridge/lectern.ts). */
function LecturesRow() {
  const [host, setHost] = useState<LecternHost | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    lecternHost().then((h) => live && setHost(h), () => live && setHost(null));
    return () => {
      live = false;
    };
  }, []);
  return (
    <SettingRow
      title="Lectures"
      hint={host
        ? <>The Lecture tab plays your lecture library from {host.device ?? "your Mac"}.</>
        : <>Your Mac serves ~/Lectern/library to the Lecture tab on any device. It needs <code>cloudflared</code> (<code>brew install cloudflared</code>).</>}
    >
      {host === undefined ? <StatusPill tone="off">Checking…</StatusPill> : host ? <StatusPill tone="ok">Connected</StatusPill> : <StatusPill tone="off">Offline</StatusPill>}
    </SettingRow>
  );
}

/** What each finger gesture does in a notebook on the iPad. */
function GestureSettings() {
  const [autoSpace, setAutoSpace] = useStoredState(AUTO_SPACE_KEY, true);
  const [bindings, setBindings] = useGestureBindings();
  const [tuning, setTuning] = useGestureTuning();
  const changed = !autoSpace || GESTURES.some((g) => bindings[g.kind] !== DEFAULT_GESTURES[g.kind]) || JSON.stringify(tuning) !== JSON.stringify(DEFAULT_TUNING);
  return (
    <SettingsSection
      id="gestures"
      description={<>Finger gestures in a notebook on the iPad. Gestures on the page with one finger are ignored just after you use the Pencil, so a resting palm doesn&rsquo;t set them off. Saved on this device only.</>}
      action={
        <button
          className="btn btn-ghost btn-sm"
          disabled={!changed}
          onClick={() => {
            setAutoSpace(true);
            setBindings(DEFAULT_GESTURES);
            setTuning(DEFAULT_TUNING);
          }}
        >
          Reset
        </button>
      }
    >
      <SettingRow title="Add writing space automatically" hint="Lift the pen near the next lesson block to add three lines. Drag a handle to adjust the gap or double-tap it to fit your writing.">
        <input type="checkbox" className="switch" aria-label="Add writing space automatically" checked={autoSpace} onChange={e => setAutoSpace(e.target.checked)} />
      </SettingRow>
      {GESTURES.map((g) => (
        <SettingRow key={g.kind} title={g.label} hint={g.hint}>
          <select
            className="field h-10 w-auto max-w-[14rem] shrink-0 py-0 text-sm"
            aria-label={g.label}
            value={bindings[g.kind]}
            onChange={(e) => setBindings({ ...bindings, [g.kind]: e.target.value as GestureAction })}
          >
            {actionsFor(g.kind).map((a) => (
              <option key={a.action} value={a.action}>
                {a.label}
              </option>
            ))}
          </select>
        </SettingRow>
      ))}
      {bindings.fingerHold === "lassoHold" && (
        <div>
          <Note>
            Lasso while held: hold a finger on the page until the ring fills, then drag around what you want and lift. It works whatever tool is selected, and a second finger cancels it.
          </Note>
        </div>
      )}

      <details className="group">
        <summary className="-my-2 flex min-h-11 cursor-pointer list-none items-center gap-1.5 font-medium text-slate-800">
          <Icon name="chevronRight" className="text-slate-400 transition-transform group-open:rotate-90" />
          Fine-tune
        </summary>
        <div className="mt-4 space-y-5">
          {(Object.keys(TUNING_RANGES) as (keyof typeof TUNING_RANGES)[]).map((k) => {
            const r = TUNING_RANGES[k];
            return (
              <label key={k} className="block">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="font-medium text-slate-800">{r.label}</span>
                  <span className="flex items-baseline gap-2">
                    {tuning[k] !== DEFAULT_TUNING[k] && (
                      <button type="button" className="text-xs font-medium text-brand-600 hover:underline" onClick={() => setTuning({ ...tuning, [k]: DEFAULT_TUNING[k] })}>
                        Reset
                      </button>
                    )}
                    <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-xs tabular-nums text-slate-700">
                      {tuning[k]} {r.unit}
                    </span>
                  </span>
                </span>
                <span className="mt-0.5 block text-xs text-slate-500">{r.hint}</span>
                <input
                  type="range"
                  aria-label={r.label}
                  min={r.min}
                  max={r.max}
                  step={r.step}
                  value={tuning[k]}
                  onChange={(e) => setTuning({ ...tuning, [k]: Number(e.target.value) })}
                  className="mt-1 block h-8 w-full"
                />
              </label>
            );
          })}
          <SettingRow label title="Show what a gesture did" hint="A short note under the toolbar, such as Undo or Lasso, so a stray gesture is noticed.">
            <input type="checkbox" className="switch" checked={tuning.showNote} onChange={(e) => setTuning({ ...tuning, showNote: e.target.checked })} />
          </SettingRow>
        </div>
      </details>
    </SettingsSection>
  );
}

function CanvasSettings({ status }: { status: Status | null }) {
  const [canvas, setCanvas] = useState<CanvasCheck | null>(null);
  const [now] = useState(() => Date.now());
  const configured = !!status?.canvas.configured;
  const daysLeft = status?.canvas.expiresAt ? Math.ceil((new Date(status.canvas.expiresAt).getTime() - now) / 86_400_000) : null;

  const checkCanvas = async () => {
    setCanvas(null);
    const r = await fetch("/api/canvas/status", { method: "POST" });
    setCanvas(await r.json());
  };

  return (
    <SettingsSection id="canvas" description="Course files from canvas.nus.edu.sg, through a token on the server.">
      <SettingRow title="Token" hint={configured ? "Configured on the server" : "Not set (CANVAS_TOKEN)"}>
        {!configured ? (
          <StatusPill tone="off">Not set</StatusPill>
        ) : daysLeft == null ? (
          <StatusPill tone="ok">Configured</StatusPill>
        ) : daysLeft > 0 ? (
          <StatusPill tone={daysLeft > 7 ? "ok" : "warn"}>Expires in {daysLeft} days</StatusPill>
        ) : (
          <StatusPill tone="warn">Expired: generate a new one</StatusPill>
        )}
      </SettingRow>
      <SettingRow
        title="Connection"
        hint={canvas ? <span className={canvas.ok ? "text-emerald-700" : "text-rose-700"}>{canvas.ok ? `Connected as ${canvas.name}` : canvas.error}</span> : "Ask Canvas whose token this is."}
      >
        <button className="btn btn-secondary shrink-0" disabled={!configured} onClick={checkCanvas}>
          Check token
        </button>
      </SettingRow>
      <p className="text-xs leading-relaxed text-slate-500">
        NUS caps tokens at 30 days. Create a new one at canvas.nus.edu.sg → Account → Settings → Approved Integrations, then update CANVAS_TOKEN and
        CANVAS_TOKEN_EXPIRES on the Worker.
      </p>
    </SettingsSection>
  );
}

function TroubleshootingSettings() {
  const [syncDebug, setSyncDebug] = useSyncDebug();
  return (
    <SettingsSection id="troubleshooting" description="For checking sync and Pencil problems. Nothing here changes your notebooks.">
      <SettingRow label title="Show sync debug menu" hint="Show timing, visibility and realtime diagnostics on this device. Enable separately on the iPad and Mac. Recording stays in memory and stops when switched off.">
        <input type="checkbox" className="switch" checked={syncDebug} onChange={e => setSyncDebug(e.target.checked)} />
      </SettingRow>
      <SettingRow title={<>Pencil test <span className="font-normal text-slate-500">· what Safari sends</span></>} hint="Record the raw Pencil events this browser delivers (position, pressure, tilt, timing) and save them as a file. Start here to report a writing problem.">
        <Link to="/pencil-test" className="btn btn-secondary shrink-0">Open<Icon name="chevronRight" className="-mr-1 text-slate-400" /></Link>
      </SettingRow>
      <SettingRow title={<>Pencil lab <span className="font-normal text-slate-500">· how padSync draws it</span></>} hint="Write with your notebook pen, then replay the recording at any speed to see how strokes are processed. Nothing written there is saved.">
        <Link to="/pencil-lab" className="btn btn-secondary shrink-0">Open<Icon name="chevronRight" className="-mr-1 text-slate-400" /></Link>
      </SettingRow>
      <SettingRow title={<>Developer guide <span className="font-normal text-slate-500">· how padSync works inside</span></>} hint="Data model, sync, the web and iPad apps, the Worker, the Mac bridge, the course pipeline and testing, in one document.">
        <Link to="/doc" className="btn btn-secondary shrink-0">Open<Icon name="chevronRight" className="-mr-1 text-slate-400" /></Link>
      </SettingRow>
      <SettingRow title="Device ID" hint="What sync diagnostics call this browser.">
        <code className="select-all text-slate-700">{deviceId()}</code>
      </SettingRow>
    </SettingsSection>
  );
}
