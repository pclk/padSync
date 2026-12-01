import { Icon, type IconName } from "./Icons";

// The building blocks of the Settings page: a section card with a tinted icon, a title and a
// short description, whose body is a list of rows split by hairlines. Every direct child of the
// body is one row and gets the same padding, so a section only lists its rows.

/** Every section in page order, grouped as the side navigation shows them. The ids are the
 *  page's anchors (/settings#gestures, #lasso, #models are linked from elsewhere). */
export const SETTINGS_SECTIONS = [
  { id: "account", title: "Account and sync", icon: "user", tint: "bg-brand-600", group: "General" },
  { id: "appearance", title: "Appearance", icon: "sun", tint: "bg-violet-500", group: "General" },
  { id: "notebook", title: "Notebook", icon: "notebook", tint: "bg-amber-500", group: "Writing" },
  { id: "gestures", title: "Touch gestures", icon: "pointer", tint: "bg-orange-500", group: "Writing" },
  { id: "lasso", title: "Lasso", icon: "lasso", tint: "bg-pink-500", group: "Writing" },
  { id: "models", title: "Chat models", icon: "sparkles", tint: "bg-fuchsia-500", group: "AI and sync" },
  { id: "performance", title: "Performance", icon: "activity", tint: "bg-emerald-500", group: "AI and sync" },
  { id: "bridge", title: "Mac bridge tokens", icon: "key", tint: "bg-gray-500", group: "AI and sync" },
  { id: "canvas", title: "NUS Canvas", icon: "school", tint: "bg-red-500", group: "Integrations" },
  { id: "troubleshooting", title: "Troubleshooting", icon: "wrench", tint: "bg-gray-500", group: "Advanced" },
] as const satisfies readonly { id: string; title: string; icon: IconName; tint: string; group: string }[];

export type SectionId = (typeof SETTINGS_SECTIONS)[number]["id"];
export const sectionInfo = (id: SectionId) => SETTINGS_SECTIONS.find((s) => s.id === id)!;

/** A section's icon on its tint, at the size of the text around it. */
export function SectionIcon({ id, className = "" }: { id: SectionId; className?: string }) {
  const { icon, tint } = sectionInfo(id);
  return (
    <span className={`grid shrink-0 place-items-center text-on-accent ${tint} ${className}`}>
      <Icon name={icon} />
    </span>
  );
}

export function SettingsSection({
  id,
  description,
  action,
  children,
}: {
  id: SectionId;
  description?: React.ReactNode;
  /** A small control beside the title, such as Reset. */
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { title } = sectionInfo(id);
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="card scroll-mt-20 overflow-hidden md:scroll-mt-8">
      <header className="flex items-start gap-3.5 px-5 pb-4 pt-5 sm:px-6">
        <SectionIcon id={id} className="size-9 rounded-[0.625rem] text-lg shadow-sm" />
        <div className="min-w-0 flex-1">
          <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold leading-9 tracking-tight text-slate-900">{title}</h2>
          {description && <p className="-mt-1 text-xs leading-relaxed text-slate-500">{description}</p>}
        </div>
        {action && <div className="shrink-0 pt-1">{action}</div>}
      </header>
      <div className="divide-y divide-slate-100 border-t border-slate-100 [&>*]:px-5 [&>*]:py-4 sm:[&>*]:px-6">{children}</div>
    </section>
  );
}

// One setting: a title and a short explanation on the left, its control on the right. `label`
// makes the whole row a <label>, so tapping the text flips a switch.
export function SettingRow({ title, hint, label, children }: { title: React.ReactNode; hint?: React.ReactNode; label?: boolean; children: React.ReactNode }) {
  const Tag = label ? "label" : "div";
  return (
    <Tag className={`flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-3 ${label ? "cursor-pointer" : ""}`}>
      <span className="min-w-[12rem] flex-1">
        <span className="block font-medium text-slate-800">{title}</span>
        {hint && <span className="mt-0.5 block text-xs leading-relaxed text-slate-500">{hint}</span>}
      </span>
      {children}
    </Tag>
  );
}

/** Read-only facts, as a two-column list. */
export function InfoList({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-slate-500">{k}</dt>
          <dd className="min-w-0 truncate text-right font-medium text-slate-800">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A small rounded label with a coloured dot: synced, offline, configured… */
export function StatusPill({ tone, children }: { tone: "ok" | "busy" | "warn" | "off"; children: React.ReactNode }) {
  const [pill, dot] = {
    ok: ["bg-emerald-50 text-emerald-700", "bg-emerald-500"],
    busy: ["bg-brand-50 text-brand-700", "bg-brand-500 animate-pulse"],
    warn: ["bg-amber-50 text-amber-800", "bg-amber-500"],
    off: ["bg-slate-100 text-slate-600", "bg-slate-400"],
  }[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${pill}`}>
      <span className={`size-1.5 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

/** A tinted note inside a section: how a choice behaves, or that something is missing. */
export function Note({ children }: { children: React.ReactNode }) {
  return <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600">{children}</p>;
}
