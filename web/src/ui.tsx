import type { ReactNode } from "react";

/**
 * The shapes every screen draws with.
 *
 * ── What this is for ──────────────────────────────────────────────────────────
 *
 * One person uses this app, alone, to do something that matters to them — so it should feel
 * considered rather than administrative. The rules are deliberately few:
 *
 *   surfaces  a hairline ring and a soft shadow, never a heavy border
 *   accent    indigo, and only on the thing you are meant to press next
 *   radius    xl for surfaces, lg for controls
 *   state     said in a word as well as a colour, so it survives a bad screen
 *
 * Everything here is a plain element with classes. No component library: there are eight shapes,
 * each exists to make one specific sentence readable, and a dependency would only hide that.
 */

/* ── Icons ───────────────────────────────────────────────────────────────────
   Inline so they cost nothing to load and inherit colour from their text. Stroked
   rather than filled, at the weight of the type they sit beside. */

export type IconName =
  | "check"
  | "file"
  | "mail"
  | "form"
  | "search"
  | "pen"
  | "inbox"
  | "arrow"
  | "plus"
  | "alert"
  | "clock"
  | "external";

const PATHS: Record<IconName, string> = {
  check: "M20 6 9 17l-5-5",
  file: "M14 3v5h5M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z",
  mail: "M3 7l9 6 9-6M3 7v10a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1Z",
  form: "M9 4h9a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8m5-4v4H4m5-4 -5 4m5 4h7M9 16h7",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35",
  pen: "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z",
  inbox: "M22 12h-6l-2 3h-4l-2-3H2m20 0-3.5-7A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1L2 12m20 0v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6",
  arrow: "M5 12h14m0 0-6-6m6 6-6 6",
  plus: "M12 5v14M5 12h14",
  alert: "M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
  clock: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-16v6l4 2",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
};

export function Icon({ name, className = "size-4" }: { name: IconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      {PATHS[name].split(" M").map((segment, index) => (
        <path key={index} d={index === 0 ? segment : `M${segment}`} />
      ))}
    </svg>
  );
}

/* ── Surfaces ────────────────────────────────────────────────────────────── */

export function Panel({
  title,
  description,
  actions,
  children,
  tone = "plain",
  className = "",
}: {
  title?: string;
  description?: ReactNode;
  /** Controls that belong to the panel's heading rather than to its body. */
  actions?: ReactNode;
  children?: ReactNode;
  tone?: "plain" | "warn" | "danger" | "accent";
  className?: string;
}) {
  const tones = {
    plain: "bg-white ring-neutral-200/80 dark:bg-neutral-900 dark:ring-neutral-800",
    warn: "bg-amber-50 ring-amber-200 dark:bg-amber-950/40 dark:ring-amber-900",
    danger: "bg-red-50 ring-red-200 dark:bg-red-950/40 dark:ring-red-900",
    accent: "bg-indigo-50/70 ring-indigo-200 dark:bg-indigo-950/30 dark:ring-indigo-900",
  } as const;

  return (
    <section className={`rounded-xl p-5 shadow-sm ring-1 ${tones[tone]} ${className}`}>
      {title || actions ? (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {title ? <h2 className="text-sm font-semibold tracking-tight">{title}</h2> : null}
            {description ? (
              <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/* ── Controls ────────────────────────────────────────────────────────────── */

export function Button({
  children,
  onClick,
  kind = "secondary",
  size = "md",
  disabled = false,
  title,
  icon,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  disabled?: boolean;
  title?: string;
  icon?: IconName;
}) {
  const kinds = {
    primary:
      "bg-indigo-600 text-white ring-indigo-600 hover:bg-indigo-700 hover:ring-indigo-700 shadow-sm",
    secondary:
      "bg-white text-neutral-800 ring-neutral-300 hover:bg-neutral-50 dark:bg-neutral-900 dark:text-neutral-200 dark:ring-neutral-700 dark:hover:bg-neutral-800",
    ghost: "bg-transparent text-neutral-600 ring-transparent hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
    danger: "bg-red-600 text-white ring-red-600 hover:bg-red-700 hover:ring-red-700 shadow-sm",
  } as const;
  const sizes = { sm: "px-2.5 py-1 text-xs gap-1.5", md: "px-3.5 py-2 text-sm gap-2" } as const;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`inline-flex items-center justify-center rounded-lg font-medium ring-1 transition-all
        focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600
        disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none
        ${kinds[kind]} ${sizes[size]}`}
    >
      {icon ? <Icon name={icon} className={size === "sm" ? "size-3.5" : "size-4"} /> : null}
      {children}
    </button>
  );
}

export function Field({
  label,
  help,
  value,
  onChange,
  placeholder,
  required = false,
  long = false,
  id,
}: {
  label: string;
  help?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  long?: boolean;
  id: string;
}) {
  const classes =
    "mt-1.5 w-full rounded-lg bg-white px-3 py-2 text-sm ring-1 ring-neutral-300 transition-shadow " +
    "placeholder:text-neutral-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 " +
    "dark:bg-neutral-900 dark:ring-neutral-700";

  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
        {required ? <span className="ml-1 text-red-600 dark:text-red-400">*</span> : null}
      </label>
      {help ? <p className="mt-0.5 text-xs text-neutral-500">{help}</p> : null}
      {long ? (
        <textarea id={id} rows={2} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={classes} />
      ) : (
        <input id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={classes} />
      )}
    </div>
  );
}

/* ── Status ──────────────────────────────────────────────────────────────── */

export function Pill({
  children,
  tone = "plain",
  icon,
  title,
}: {
  children: ReactNode;
  tone?: "plain" | "accent" | "warn" | "danger" | "good";
  icon?: IconName;
  title?: string;
}) {
  /** Hue and words both, so the difference survives a bad screen and colour-blindness. */
  const tones = {
    plain: "bg-neutral-100 text-neutral-600 ring-neutral-200 dark:bg-neutral-800 dark:text-neutral-400 dark:ring-neutral-700",
    accent: "bg-indigo-50 text-indigo-700 ring-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:ring-indigo-900",
    warn: "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-900",
    danger: "bg-red-50 text-red-700 ring-red-200 dark:bg-red-950/60 dark:text-red-300 dark:ring-red-900",
    good: "bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-900",
  } as const;

  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ${tones[tone]}`}
    >
      {icon ? <Icon name={icon} className="size-3" /> : null}
      {children}
    </span>
  );
}

export function Stat({
  value,
  label,
  tone = "plain",
}: {
  value: ReactNode;
  label: string;
  tone?: "plain" | "accent" | "good" | "warn";
}) {
  const tones = {
    plain: "text-neutral-900 dark:text-neutral-100",
    accent: "text-indigo-600 dark:text-indigo-400",
    good: "text-emerald-600 dark:text-emerald-400",
    warn: "text-amber-600 dark:text-amber-400",
  } as const;

  return (
    <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-neutral-200/80 dark:bg-neutral-900 dark:ring-neutral-800">
      <div className={`text-2xl font-semibold tabular-nums tracking-tight ${tones[tone]}`}>{value}</div>
      <div className="mt-0.5 text-xs text-neutral-500">{label}</div>
    </div>
  );
}

/* ── States ──────────────────────────────────────────────────────────────── */

/** A step that cannot run yet, said where the button would be. */
export function Blocked({ why, action }: { why: string; action?: ReactNode }) {
  return (
    <Panel tone="warn">
      <div className="flex gap-3">
        <Icon name="alert" className="mt-0.5 size-5 text-amber-600 dark:text-amber-500" />
        <div className="min-w-0">
          <p className="text-sm text-amber-900 dark:text-amber-200">{why}</p>
          {action ? <div className="mt-3">{action}</div> : null}
        </div>
      </div>
    </Panel>
  );
}

export function Problem({ why, retry }: { why: string; retry?: () => void }) {
  return (
    <Panel tone="danger">
      <div className="flex gap-3">
        <Icon name="alert" className="mt-0.5 size-5 text-red-600 dark:text-red-400" />
        <div className="min-w-0">
          <p className="text-sm font-medium text-red-800 dark:text-red-300">{why}</p>
          {retry ? (
            <div className="mt-3">
              <Button onClick={retry} size="sm">
                Try again
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

export function Nothing({
  title,
  icon,
  children,
}: {
  title: string;
  icon?: IconName;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-neutral-200/80 dark:bg-neutral-900 dark:ring-neutral-800">
      {icon ? (
        <span className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full bg-neutral-100 text-neutral-400 dark:bg-neutral-800 dark:text-neutral-500">
          <Icon name={icon} className="size-5" />
        </span>
      ) : null}
      <p className="text-base font-medium">{title}</p>
      {children ? (
        <div className="mx-auto mt-2 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** A heading for a step, so every screen opens the same way. */
export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header>
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {children ? (
        <p className="mt-1.5 max-w-3xl text-sm text-neutral-600 dark:text-neutral-400">{children}</p>
      ) : null}
    </header>
  );
}
