import { type ReactNode } from "react";
import { cx } from "./cx";

export interface FieldProps {
  label?: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  hintSize?: "xs" | "11";
  error?: ReactNode;
  className?: string;
  labelClassName?: string;
  hintClassName?: string;
  errorClassName?: string;
  children: ReactNode;
}

export function Field({
  label,
  htmlFor,
  hint,
  hintSize = "xs",
  error,
  className,
  labelClassName,
  hintClassName,
  errorClassName,
  children,
}: FieldProps) {
  return (
    <div className={cx(className)}>
      {label !== undefined && (
        <label
          htmlFor={htmlFor}
          className={cx(
            "block text-xs font-bold text-slate-700 mb-1",
            labelClassName,
          )}
        >
          {label}
        </label>
      )}
      {children}
      {hint !== undefined && (
        <p
          className={cx(
            hintSize === "11"
              ? "text-[11px] text-slate-500 mt-1"
              : "text-xs text-slate-500 mt-1",
            hintClassName,
          )}
        >
          {hint}
        </p>
      )}
      {error !== undefined && (
        <p
          className={cx(
            "text-xs font-semibold text-rose-700 mt-1",
            errorClassName,
          )}
        >
          {error}
        </p>
      )}
    </div>
  );
}
