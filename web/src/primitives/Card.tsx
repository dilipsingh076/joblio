import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type CardVariant = "default" | "selected" | "flat" | "elevated";
export type CardRadius = "xl" | "2xl" | "3xl";
export type CardPadding = "none" | "sm" | "md" | "panel" | "lg";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  variant?: CardVariant;
  radius?: CardRadius;
  padding?: CardPadding;
  interactive?: boolean;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<CardVariant, string> = {
  default: "bg-white border-slate-200",
  selected: "bg-indigo-50 border-indigo-400",
  flat: "bg-white border-slate-200/80",
  elevated: "bg-white border-slate-200/80 shadow-sm",
};

const RADIUS_CLASSES: Record<CardRadius, string> = {
  xl: "rounded-xl",
  "2xl": "rounded-2xl",
  "3xl": "rounded-3xl",
};

const PADDING_CLASSES: Record<CardPadding, string> = {
  none: "",
  sm: "p-3",
  md: "p-4",
  panel: "p-6",
  lg: "p-12",
};

export const Card = forwardRef<HTMLDivElement, CardProps>(function Card(
  {
    variant = "default",
    radius = "xl",
    padding = "sm",
    interactive = false,
    className,
    children,
    ...rest
  },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cx(
        "border",
        RADIUS_CLASSES[radius],
        PADDING_CLASSES[padding],
        VARIANT_CLASSES[variant],
        interactive && variant === "default" && "hover:border-indigo-400",
        interactive && "cursor-pointer",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
});
