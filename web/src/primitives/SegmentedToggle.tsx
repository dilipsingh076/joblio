import { type ReactNode } from "react";
import { cx } from "./cx";

export type SegmentedToggleTone = "indigo" | "slate";

export interface SegmentedToggleOption<T extends string> {
  value: T;
  label: ReactNode;
  count?: number | string;
  title?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

export interface SegmentedToggleProps<T extends string> {
  options: readonly SegmentedToggleOption<T>[];
  value: T;
  onChange: (value: T) => void;
  tone?: SegmentedToggleTone;
  ariaLabel?: string;
  className?: string;
  optionClassName?: string;
}

const ACTIVE_CLASSES: Record<SegmentedToggleTone, string> = {
  indigo: "bg-white text-indigo-700 shadow-xs font-black",
  slate: "bg-white text-slate-900 shadow-xs font-black",
};

export function SegmentedToggle<T extends string>({
  options,
  value,
  onChange,
  tone = "indigo",
  ariaLabel,
  className,
  optionClassName,
}: SegmentedToggleProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cx(
        "flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200 text-xs font-bold shrink-0",
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            aria-label={opt.ariaLabel}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={cx(
              "px-3 py-1.5 rounded-lg transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50",
              active
                ? ACTIVE_CLASSES[tone]
                : "text-slate-600 hover:text-slate-900",
              optionClassName,
            )}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span className="text-xs opacity-75 font-mono">
                ({opt.count})
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
