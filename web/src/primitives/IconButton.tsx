import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type IconButtonVariant =
  | "ghost"
  | "ghost-plain"
  | "outline-muted"
  | "outline-slate"
  | "subtle"
  | "subtle-dark";

export type IconButtonSize = "sm" | "md" | "round-sm" | "round-md";

export interface IconButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<IconButtonVariant, string> = {
  ghost:
    "text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-50",
  "ghost-plain":
    "text-slate-400 hover:text-slate-700 disabled:opacity-50",
  "outline-muted":
    "bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 shadow-xs disabled:opacity-50",
  "outline-slate":
    "bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 disabled:opacity-50",
  subtle:
    "text-slate-500 hover:text-slate-800 hover:bg-slate-100 disabled:opacity-50",
  "subtle-dark":
    "text-slate-500 hover:text-slate-900 hover:bg-slate-100",
};

const SIZE_CLASSES: Record<IconButtonSize, string> = {
  sm: "p-1.5 rounded-lg",
  md: "p-2 rounded-xl",
  "round-sm": "p-1.5 rounded-full",
  "round-md": "p-2 rounded-full",
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      variant = "ghost",
      size = "sm",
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
        className={cx(
          "cursor-pointer",
          SIZE_CLASSES[size],
          VARIANT_CLASSES[variant],
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    );
  },
);
