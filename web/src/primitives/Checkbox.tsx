import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type CheckboxTone = "indigo" | "emerald" | "sky";
export type CheckboxSize = "sm" | "md";

export interface CheckboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> {
  tone?: CheckboxTone;
  size?: CheckboxSize;
  title?: string;
  labelClassName?: string;
  children?: ReactNode;
}

const TONE_CLASSES: Record<CheckboxTone, string> = {
  indigo: "accent-indigo-600",
  emerald: "accent-emerald-600",
  sky: "accent-sky-600",
};

const SIZE_CLASSES: Record<CheckboxSize, string> = {
  sm: "size-3.5",
  md: "size-4",
};

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(
  function Checkbox(
    {
      tone = "indigo",
      size = "md",
      title,
      className,
      labelClassName,
      children,
      ...rest
    },
    ref,
  ) {
    const inputEl = (
      <input
        ref={ref}
        type="checkbox"
        title={children === undefined ? title : undefined}
        className={cx(
          SIZE_CLASSES[size],
          TONE_CLASSES[tone],
          "cursor-pointer",
          className,
        )}
        {...rest}
      />
    );

    if (children === undefined) {
      return inputEl;
    }

    return (
      <label
        title={title}
        className={cx(
          "flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer select-none",
          labelClassName,
        )}
      >
        {inputEl}
        <span>{children}</span>
      </label>
    );
  },
);
