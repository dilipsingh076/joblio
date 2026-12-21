import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type BadgeTone =
  | "slate"
  | "neutral"
  | "slate-soft"
  | "slate-light"
  | "muted"
  | "emerald"
  | "emerald-solid"
  | "amber"
  | "amber-deep"
  | "rose"
  | "purple"
  | "indigo"
  | "sky"
  | "cyan";

export type BadgeSize =
  | "micro"
  | "micro-black"
  | "sm"
  | "tag"
  | "card"
  | "chip"
  | "chip-bold"
  | "chip-extrabold"
  | "chip-black"
  | "chip-xl"
  | "status-xl"
  | "md"
  | "md-extrabold"
  | "md-black"
  | "pill"
  | "pill-black"
  | "pill-md"
  | "pill-bold"
  | "pill-sm-bold"
  | "pill-sm-black"
  | "pill-lg"
  | "pill-xs"
  | "pill-xs-bold"
  | "pill-xl-black"
  | "count";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  size?: BadgeSize;
  bordered?: boolean;
  strong?: boolean;
  children?: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  slate: "bg-slate-100 text-slate-600",
  neutral: "bg-slate-100 text-slate-700",
  "slate-soft": "bg-slate-200/80 text-slate-600",
  "slate-light": "bg-slate-50 text-slate-600",
  muted: "bg-slate-50 text-slate-500",
  emerald: "bg-emerald-50 text-emerald-700",
  "emerald-solid": "bg-emerald-600 text-white",
  amber: "bg-amber-50 text-amber-700",
  "amber-deep": "bg-amber-50 text-amber-800",
  rose: "bg-rose-50 text-rose-700",
  purple: "bg-purple-50 text-purple-700",
  indigo: "bg-indigo-50 text-indigo-700",
  sky: "bg-sky-50 text-sky-700",
  cyan: "bg-cyan-50 text-cyan-700",
};

const TONE_STRONG_CLASSES: Record<BadgeTone, string> = {
  slate: "bg-slate-200/80 text-slate-700",
  neutral: "bg-slate-200/70 text-slate-700",
  "slate-soft": "bg-slate-200 text-slate-700",
  "slate-light": "bg-slate-100 text-slate-700",
  muted: "bg-slate-100 text-slate-600",
  emerald: "bg-emerald-100 text-emerald-800",
  "emerald-solid": "bg-emerald-700 text-white",
  amber: "bg-amber-100 text-amber-800",
  "amber-deep": "bg-amber-100 text-amber-800",
  rose: "bg-rose-100 text-rose-800",
  purple: "bg-purple-100 text-purple-800",
  indigo: "bg-indigo-100 text-indigo-800",
  sky: "bg-sky-100 text-sky-800",
  cyan: "bg-cyan-100 text-cyan-800",
};

const BORDER_CLASSES: Record<BadgeTone, string> = {
  slate: "border border-slate-200",
  neutral: "border border-slate-200",
  "slate-soft": "border border-slate-200",
  "slate-light": "border border-slate-200",
  muted: "border border-slate-200",
  emerald: "border border-emerald-200",
  "emerald-solid": "border border-emerald-600",
  amber: "border border-amber-200",
  "amber-deep": "border border-amber-200",
  rose: "border border-rose-200",
  purple: "border border-purple-200",
  indigo: "border border-indigo-200",
  sky: "border border-sky-200/70",
  cyan: "border border-cyan-200",
};

const SIZE_CLASSES: Record<BadgeSize, string> = {
  micro: "px-1 py-px rounded text-[10px] font-bold",
  "micro-black": "px-1.5 py-0.5 rounded text-[10px] font-black",
  sm: "px-1.5 py-0.5 rounded font-bold",
  tag: "px-1.5 py-0.5 rounded text-[11px] font-semibold",
  card: "px-1.5 rounded text-xs font-semibold",
  chip: "px-2 py-0.5 rounded-lg text-xs font-bold",
  "chip-bold": "px-2.5 py-0.5 rounded-lg text-xs font-bold",
  "chip-extrabold": "px-2.5 py-0.5 rounded-lg text-xs font-extrabold",
  "chip-black": "px-2.5 py-0.5 rounded-lg text-xs font-black",
  "chip-xl": "px-2.5 py-1 rounded-xl text-xs font-bold",
  "status-xl": "px-3 py-1.5 rounded-xl text-xs font-black",
  md: "px-2 py-0.5 rounded-md text-[11px] font-bold",
  "md-extrabold": "px-2 py-0.5 rounded-md text-xs font-extrabold",
  "md-black": "px-2 py-0.5 rounded-md text-xs font-black",
  pill: "px-1.5 py-0.2 rounded-full text-xs font-extrabold",
  "pill-black": "px-1.5 py-0.2 rounded-full text-xs font-black",
  "pill-md": "px-2.5 py-0.5 rounded-full text-xs font-extrabold",
  "pill-bold": "px-2.5 py-0.5 rounded-full text-xs font-bold",
  "pill-sm-bold": "px-3 py-1 rounded-full text-xs font-bold",
  "pill-sm-black": "px-2 py-0.5 rounded-full text-xs font-black",
  "pill-lg": "px-3 py-1 rounded-full text-xs font-black",
  "pill-xs": "px-2.5 py-1 rounded-full text-xs font-semibold",
  "pill-xs-bold": "px-2.5 py-1 rounded-full text-xs font-bold",
  "pill-xl-black": "px-2.5 py-0.5 rounded-xl text-xs font-black",
  count: "px-1.5 py-0.5 rounded-full text-[11px] font-black leading-none",
};

export const Badge = forwardRef<HTMLSpanElement, BadgeProps>(
  function Badge(
    {
      tone = "slate",
      size = "card",
      bordered = false,
      strong = false,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <span
        ref={ref}
        className={cx(
          SIZE_CLASSES[size],
          strong ? TONE_STRONG_CLASSES[tone] : TONE_CLASSES[tone],
          bordered && BORDER_CLASSES[tone],
          className,
        )}
        {...rest}
      >
        {children}
      </span>
    );
  },
);
