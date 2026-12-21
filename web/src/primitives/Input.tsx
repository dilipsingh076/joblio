import { forwardRef, type InputHTMLAttributes } from "react";
import { cx } from "./cx";

export type InputVariant = "subtle" | "subtle-emerald" | "white" | "white-ring" | "white-soft" | "soft" | "soft-flat" | "soft-search" | "plain" | "outline";
export type InputSize = "xs" | "sm" | "md" | "md-compact" | "md-xs" | "search-md" | "lg";

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  variant?: InputVariant;
  size?: InputSize;
  mono?: boolean;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<InputVariant, string> = {
  subtle:
    "bg-slate-50/70 text-slate-900 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none",
  "subtle-emerald":
    "bg-slate-50/70 text-emerald-700 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none",
  white:
    "bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500",
  "white-ring":
    "bg-white text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100",
  "white-soft":
    "bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200",
  soft:
    "bg-slate-50 text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-200",
  "soft-flat":
    "bg-slate-50 text-slate-900",
  "soft-search":
    "bg-slate-50 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all",
  plain:
    "bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500",
  outline:
    "bg-white text-slate-900 focus:border-indigo-500 focus:outline-none",
};

const SIZE_CLASSES: Record<InputSize, string> = {
  xs: "rounded-lg px-2 py-1 text-xs",
  sm: "rounded-xl px-2.5 py-1.5 text-xs",
  md: "rounded-xl px-3.5 py-2 text-sm",
  "md-compact": "rounded-xl px-3 py-2 text-sm",
  "md-xs": "rounded-xl px-3.5 py-2 text-xs",
  "search-md": "rounded-xl pl-9 pr-3 py-2 text-xs font-medium",
  lg: "rounded-xl px-3.5 py-2.5 text-sm",
};

const MONO_SIZE_CLASSES: Record<InputSize, string> = {
  xs: "rounded-lg px-2 py-1 font-mono text-xs",
  sm: "rounded-xl px-2.5 py-1.5 font-mono text-xs",
  md: "rounded-xl px-3.5 py-2 font-mono text-xs",
  "md-compact": "rounded-xl px-3 py-2 font-mono text-xs",
  "md-xs": "rounded-xl px-3.5 py-2 font-mono text-xs",
  "search-md": "rounded-xl pl-9 pr-3 py-2 font-mono text-xs",
  lg: "rounded-xl px-3.5 py-2.5 font-mono text-xs",
};

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    variant = "subtle",
    size = "md",
    mono = false,
    fullWidth = true,
    className,
    ...rest
  },
  ref,
) {
  return (
    <input
      ref={ref}
      className={cx(
        fullWidth && "w-full",
        "border border-slate-200",
        mono ? MONO_SIZE_CLASSES[size] : SIZE_CLASSES[size],
        VARIANT_CLASSES[variant],
        className,
      )}
      {...rest}
    />
  );
});
