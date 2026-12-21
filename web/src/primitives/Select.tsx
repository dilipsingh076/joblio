import { forwardRef, type SelectHTMLAttributes } from "react";
import { cx } from "./cx";

export type SelectVariant = "white" | "white-soft" | "subtle" | "plain" | "soft-plain" | "outline" | "clean";
export type SelectSize = "xs" | "sm" | "sm-xl" | "md" | "md-compact" | "lg";

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  variant?: SelectVariant;
  size?: SelectSize;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<SelectVariant, string> = {
  white:
    "bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500",
  "white-soft":
    "bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200",
  subtle:
    "bg-slate-50/70 text-slate-900 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none",
  plain:
    "bg-white text-slate-700 focus:outline-none",
  "soft-plain":
    "bg-slate-50 text-slate-700 focus:outline-none",
  outline:
    "bg-white text-slate-900 focus:border-indigo-500 focus:outline-none",
  clean:
    "bg-white text-slate-900",
};

const SIZE_CLASSES: Record<SelectSize, string> = {
  xs: "rounded-lg px-2 py-1 text-xs",
  sm: "rounded-lg px-2 py-1.5 text-xs",
  "sm-xl": "rounded-xl px-2.5 py-1.5 text-xs font-bold",
  md: "rounded-xl px-3.5 py-2 text-xs font-semibold",
  "md-compact": "rounded-xl px-3 py-2 text-sm",
  lg: "rounded-xl px-3.5 py-2.5 text-sm",
};

export const Select = forwardRef<HTMLSelectElement, SelectProps>(
  function Select(
    {
      variant = "white",
      size = "md",
      fullWidth = false,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <select
        ref={ref}
        className={cx(
          fullWidth && "w-full",
          "border border-slate-200 cursor-pointer",
          SIZE_CLASSES[size],
          VARIANT_CLASSES[variant],
          className,
        )}
        {...rest}
      >
        {children}
      </select>
    );
  },
);
