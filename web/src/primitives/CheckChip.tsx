import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type CheckChipTone = "emerald" | "sky";
export type CheckChipSize = "sm" | "compact" | "md";

export interface CheckChipProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> {
  tone?: CheckChipTone;
  size?: CheckChipSize;
  count?: number | string;
  labelClassName?: string;
  children?: ReactNode;
}

const SIZE_CLASSES: Record<CheckChipSize, string> = {
  sm: "gap-1.5 px-2.5 py-1 rounded-lg",
  compact: "gap-1.5 px-3 py-1.5 rounded-xl text-xs transition-all",
  md: "gap-2 px-3.5 py-2 rounded-2xl text-xs",
};

const CHECKED_CLASSES: Record<CheckChipTone, string> = {
  emerald: "bg-emerald-50 text-emerald-800 border-emerald-300",
  sky: "bg-sky-50 text-sky-800 border-sky-300",
};

const UNCHECKED_CLASSES: Record<CheckChipSize, string> = {
  sm: "bg-white text-slate-600 border-slate-200 hover:bg-slate-50",
  compact: "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100",
  md: "bg-white text-slate-700 border-slate-200 hover:bg-slate-50",
};

const ACCENT_CLASSES: Record<CheckChipTone, string> = {
  emerald: "accent-emerald-600",
  sky: "accent-sky-600",
};

export const CheckChip = forwardRef<HTMLInputElement, CheckChipProps>(
  function CheckChip(
    {
      tone = "emerald",
      size = "sm",
      checked = false,
      count,
      title,
      className,
      labelClassName,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <label
        title={title}
        className={cx(
          "flex items-center border font-bold cursor-pointer select-none",
          size === "md" && "transition-all",
          SIZE_CLASSES[size],
          checked ? CHECKED_CLASSES[tone] : UNCHECKED_CLASSES[size],
          checked && size === "md" && "shadow-xs",
          labelClassName,
        )}
      >
        <input
          ref={ref}
          type="checkbox"
          checked={checked}
          className={cx(ACCENT_CLASSES[tone], "cursor-pointer", className)}
          {...rest}
        />
        <span>{children}</span>
        {count !== undefined && (
          <span className="font-mono text-xs opacity-75">({count})</span>
        )}
      </label>
    );
  },
);
