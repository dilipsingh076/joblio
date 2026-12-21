import { forwardRef, type TextareaHTMLAttributes } from "react";
import { cx } from "./cx";

export type TextareaVariant = "subtle" | "white" | "white-soft" | "soft" | "soft-flat" | "plain" | "outline" | "body";
export type TextareaSize = "xs" | "sm" | "md" | "md-compact" | "lg" | "panel";

export interface TextareaProps
  extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  variant?: TextareaVariant;
  size?: TextareaSize;
  mono?: boolean;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<TextareaVariant, string> = {
  subtle:
    "bg-slate-50/70 text-slate-900 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none",
  white:
    "bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500",
  "white-soft":
    "bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200",
  soft:
    "bg-slate-50 text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-200",
  "soft-flat":
    "bg-slate-50 text-slate-900",
  plain:
    "bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500",
  outline:
    "bg-white text-slate-900 focus:border-indigo-500 focus:outline-none",
  body:
    "bg-slate-50/50 text-slate-900 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none",
};

const SIZE_CLASSES: Record<TextareaSize, string> = {
  xs: "rounded-lg px-2 py-1 text-xs",
  sm: "rounded-xl px-2.5 py-1.5 text-xs",
  md: "rounded-xl px-3.5 py-2 text-sm",
  "md-compact": "rounded-xl px-3 py-2 text-sm",
  lg: "rounded-xl px-3.5 py-2.5 text-sm",
  panel: "rounded-2xl p-4 text-sm",
};

const MONO_SIZE_CLASSES: Record<TextareaSize, string> = {
  xs: "rounded-lg px-2 py-1 font-mono text-xs",
  sm: "rounded-xl px-2.5 py-1.5 font-mono text-xs",
  md: "rounded-xl px-3.5 py-2 font-mono text-xs",
  "md-compact": "rounded-xl px-3 py-2 font-mono text-xs",
  lg: "rounded-xl px-3.5 py-2.5 font-mono text-xs",
  panel: "rounded-2xl p-4 font-mono text-xs",
};

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  function Textarea(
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
      <textarea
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
  },
);
