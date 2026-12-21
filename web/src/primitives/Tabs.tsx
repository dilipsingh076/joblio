import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cx } from "./cx";

export type TabsTone =
  | "slate"
  | "slate-soft"
  | "emerald-soft"
  | "blue-soft"
  | "indigo"
  | "indigo-solid"
  | "indigo-panel"
  | "slate-compact"
  | "dark";
export type TabsSize = "sm" | "md" | "md-medium" | "xs";

export interface TabsProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
}

export interface TabsListProps extends HTMLAttributes<HTMLDivElement> {
  tone?: TabsTone;
  children?: ReactNode;
}

export interface TabsTabProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  active?: boolean;
  tone?: TabsTone;
  size?: TabsSize;
  icon?: ReactNode;
  count?: number | string;
  badge?: ReactNode;
  children?: ReactNode;
}

const LIST_TONE_CLASSES: Record<TabsTone, string> = {
  slate:
    "flex items-center gap-1.5 p-1.5 rounded-2xl bg-slate-100/90 border border-slate-200/80 flex-wrap",
  "slate-soft":
    "flex items-center gap-1 bg-slate-100/80 p-1 rounded-2xl border border-slate-200/80 flex-wrap",
  "emerald-soft":
    "flex items-center gap-1 bg-slate-100/80 p-1 rounded-2xl border border-slate-200/80 flex-wrap",
  "blue-soft":
    "flex items-center gap-1 bg-slate-100/80 p-1 rounded-2xl border border-slate-200/80 flex-wrap",
  indigo:
    "flex items-center gap-1 p-1.5 rounded-2xl bg-indigo-50/80 border border-indigo-200/80",
  "indigo-solid":
    "flex items-center gap-1.5 p-1 rounded-2xl bg-slate-100 border border-slate-200/80 w-fit flex-wrap",
  "indigo-panel":
    "flex items-center gap-1.5 p-1.5 rounded-2xl bg-slate-100/90 border border-slate-200/80 shadow-inner flex-wrap",
  "slate-compact":
    "flex items-center gap-1 p-1 rounded-2xl bg-slate-100/90 border border-slate-200/80 w-fit max-w-full overflow-x-auto",
  dark: "flex gap-1",
};

const TAB_SIZE_CLASSES: Record<TabsSize, string> = {
  sm: "px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer",
  md: "px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer",
  "md-medium":
    "px-3.5 py-1.5 rounded-xl text-xs font-medium transition-all shrink-0 flex items-center gap-1.5 cursor-pointer",
  xs: "px-2 py-1 rounded-lg text-[11px] font-bold cursor-pointer",
};

const TAB_ACTIVE_CLASSES: Record<TabsTone, string> = {
  slate: "bg-white text-slate-900 shadow-sm font-black",
  "slate-soft": "bg-white text-indigo-700 shadow-xs",
  "emerald-soft": "bg-white text-emerald-700 shadow-xs",
  "blue-soft": "bg-white text-blue-700 shadow-xs",
  indigo: "bg-white text-indigo-800 shadow-sm font-black",
  "indigo-solid": "bg-indigo-600 text-white shadow-xs",
  "indigo-panel": "bg-indigo-600 text-white shadow-sm",
  "slate-compact": "bg-white text-slate-900 shadow-sm font-black",
  dark: "bg-slate-900 text-white",
};

const TAB_INACTIVE_CLASSES: Record<TabsTone, string> = {
  slate: "text-slate-600 hover:text-slate-900 hover:bg-white/60",
  "slate-soft": "text-slate-600 hover:text-slate-900",
  "emerald-soft": "text-slate-600 hover:text-slate-900",
  "blue-soft": "text-slate-600 hover:text-slate-900",
  indigo: "text-indigo-700/80 hover:text-indigo-900 hover:bg-white/60",
  "indigo-solid": "text-slate-600 hover:text-slate-900 hover:bg-white/80",
  "indigo-panel": "text-slate-600 hover:text-slate-900 hover:bg-white/80",
  "slate-compact": "text-slate-600 hover:text-slate-900 hover:bg-white/60",
  dark: "text-slate-600 hover:bg-slate-200",
};

const TabsRoot = forwardRef<HTMLDivElement, TabsProps>(function Tabs(
  { className, children, ...rest },
  ref,
) {
  return (
    <div ref={ref} className={cx(className)} {...rest}>
      {children}
    </div>
  );
});

const TabsList = forwardRef<HTMLDivElement, TabsListProps>(function TabsList(
  { tone = "slate", className, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      role="tablist"
      className={cx(LIST_TONE_CLASSES[tone], className)}
      {...rest}
    >
      {children}
    </div>
  );
});

const TabsTab = forwardRef<HTMLButtonElement, TabsTabProps>(function TabsTab(
  {
    active = false,
    tone = "slate",
    size = "md",
    icon,
    count,
    badge,
    type = "button",
    className,
    children,
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      role="tab"
      aria-selected={active}
      className={cx(
        TAB_SIZE_CLASSES[size],
        active ? TAB_ACTIVE_CLASSES[tone] : TAB_INACTIVE_CLASSES[tone],
        className,
      )}
      {...rest}
    >
      {icon}
      <span>{children}</span>
      {badge}
      {count !== undefined && (
        <span className="text-xs opacity-75 font-mono">({count})</span>
      )}
    </button>
  );
});

export const Tabs = Object.assign(TabsRoot, {
  List: TabsList,
  Tab: TabsTab,
});
