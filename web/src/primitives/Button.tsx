import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import { cx } from "./cx";

export type ButtonVariant =
  | "primary"
  | "primary-fade"
  | "primary-solid"
  | "primary-strong"
  | "primary-bordered"
  | "dark"
  | "success"
  | "success-fade"
  | "success-strong"
  | "outline"
  | "outline-clean"
  | "outline-ghost"
  | "outline-indigo"
  | "outline-muted"
  | "outline-row"
  | "outline-slate"
  | "outline-strong"
  | "outline-subtle"
  | "outline-white"
  | "outline-danger"
  | "outline-field"
  | "neutral"
  | "neutral-strong"
  | "neutral-indigo"
  | "subtle"
  | "soft-indigo"
  | "soft-emerald"
  | "soft-emerald-chip"
  | "soft-danger"
  | "danger-text"
  | "ghost"
  | "ghost-light"
  | "ghost-slate"
  | "ghost-indigo"
  | "neutral-flat"
  | "neutral-flat-strong"
  | "danger-ghost"
  | "gradient"
  | "gradient-violet"
  | "gradient-purple"
  | "gradient-blue"
  | "gradient-emerald";

export type ButtonSize =
  | "xs"
  | "xs-tight"
  | "xs-bold"
  | "xs-md"
  | "xs-xl"
  | "row"
  | "row-xs"
  | "sm"
  | "sm-tall"
  | "sm-tall-black"
  | "sm-xl"
  | "compact"
  | "compact-black"
  | "compact-tall"
  | "compact-tall-black"
  | "compact-wide"
  | "compact-strong"
  | "wide-tall-black"
  | "sm-xl-tall"
  | "md"
  | "lg"
  | "lg-wide"
  | "icon"
  | "icon-sm"
  | "none";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50",
  "primary-fade":
    "bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-40",
  "primary-solid":
    "bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-50",
  "primary-strong":
    "bg-indigo-600 hover:bg-indigo-700 text-white font-black shadow-md shadow-indigo-600/20 disabled:opacity-50",
  "primary-bordered":
    "bg-indigo-600 text-white border border-indigo-600 shadow-xs disabled:opacity-50",
  dark:
    "bg-slate-900 text-white hover:bg-slate-700 disabled:opacity-50",
  success:
    "bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50",
  "success-fade":
    "bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40",
  "success-strong":
    "bg-emerald-600 hover:bg-emerald-700 text-white shadow-md shadow-emerald-600/20 disabled:opacity-50",
  outline:
    "bg-white hover:bg-slate-50 text-slate-800 border border-slate-200 disabled:opacity-50",
  "outline-clean":
    "border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 disabled:opacity-50",
  "outline-ghost":
    "border border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-50",
  "outline-indigo":
    "border border-indigo-200 bg-white hover:bg-indigo-50 text-indigo-700 disabled:opacity-50",
  "outline-slate":
    "bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 font-bold disabled:opacity-50",
  "outline-muted":
    "bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 shadow-xs disabled:opacity-50",
  "outline-row":
    "border border-slate-200 text-slate-700 hover:bg-slate-100 disabled:opacity-50",
  "outline-strong":
    "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 disabled:opacity-50",
  "outline-subtle":
    "bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 shadow-xs disabled:opacity-50",
  "outline-white":
    "border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-50",
  "outline-danger":
    "border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 disabled:opacity-50",
  "outline-field":
    "border border-slate-200 bg-white text-slate-900 focus:border-indigo-500 focus:outline-none",
  neutral:
    "bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 disabled:opacity-50",
  "neutral-strong":
    "bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 disabled:opacity-50",
  "neutral-indigo":
    "bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200 disabled:opacity-50",
  subtle:
    "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30",
  "soft-indigo":
    "border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 disabled:opacity-50",
  "soft-emerald":
    "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200",
  "soft-emerald-chip":
    "bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200",
  "soft-danger":
    "bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 disabled:opacity-50",
  "danger-text":
    "text-rose-600 hover:bg-rose-50 disabled:opacity-50",
  ghost:
    "text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-50",
  "ghost-light":
    "text-slate-500 hover:text-slate-900 hover:bg-white/70",
  "ghost-slate":
    "text-slate-600 hover:bg-slate-100 disabled:opacity-50",
  "ghost-indigo":
    "text-indigo-600 hover:text-indigo-800 disabled:opacity-50",
  "neutral-flat":
    "bg-slate-100 hover:bg-slate-200 text-slate-700 disabled:opacity-50",
  "neutral-flat-strong":
    "bg-slate-100 hover:bg-slate-200 text-slate-800 disabled:opacity-50",
  "danger-ghost":
    "text-rose-600 hover:bg-rose-50 border border-transparent hover:border-rose-200 disabled:opacity-50",
  gradient:
    "bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white shadow-md shadow-indigo-500/20 disabled:opacity-50",
  "gradient-violet":
    "bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white shadow-md shadow-indigo-500/20 disabled:opacity-40",
  "gradient-purple":
    "bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white shadow-md shadow-indigo-600/20 disabled:opacity-50",
  "gradient-blue":
    "bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-500 hover:to-blue-500 text-white shadow-md shadow-indigo-600/20 disabled:opacity-50",
  "gradient-emerald":
    "bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white shadow-md shadow-emerald-600/20 disabled:opacity-50",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "px-2.5 py-1 rounded-lg text-xs font-semibold",
  "xs-tight": "px-2 py-1 rounded-lg text-xs font-bold",
  "xs-bold": "px-2.5 py-1 rounded-lg text-xs font-bold",
  "xs-md": "px-3 py-1.5 rounded-lg text-xs font-bold",
  "xs-xl": "px-3 py-1.5 rounded-xl text-xs font-bold",
  row: "px-3 py-1 rounded-lg text-sm font-semibold",
  "row-xs": "px-3 py-1 rounded-lg text-xs font-bold",
  sm: "px-3.5 py-1.5 rounded-xl text-xs font-bold",
  "sm-tall": "px-3.5 py-2 rounded-xl text-xs font-bold",
  "sm-tall-black": "px-3.5 py-2 rounded-xl text-xs font-black",
  "sm-xl": "px-3 py-2 rounded-xl text-xs font-bold",
  compact: "px-4 py-2 rounded-xl text-xs font-bold",
  "compact-black": "px-4 py-2 rounded-xl text-xs font-black",
  "compact-tall": "px-4 py-2.5 rounded-xl text-xs font-bold",
  "compact-tall-black": "px-4 py-2.5 rounded-xl text-xs font-black",
  "compact-wide": "px-5 py-2 rounded-xl text-xs font-bold",
  "compact-strong": "px-5 py-2 rounded-xl text-xs font-black",
  "wide-tall-black": "px-5 py-2.5 rounded-xl text-xs font-black",
  "sm-xl-tall": "px-3 py-2.5 rounded-xl text-xs font-bold",
  md: "px-4 py-2 rounded-lg text-sm font-semibold",
  lg: "px-5 py-2.5 rounded-2xl text-xs font-extrabold",
  "lg-wide": "px-6 py-2.5 rounded-2xl text-xs font-black",
  icon: "p-2 rounded-xl",
  "icon-sm": "p-1.5 rounded-xl text-xs",
  none: "",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant = "primary",
      size = "md",
      loading = false,
      disabled = false,
      type = "button",
      href,
      target,
      rel,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    const isDisabled = disabled || loading;
    const classes = cx(
      "cursor-pointer",
      SIZE_CLASSES[size],
      VARIANT_CLASSES[variant],
      className,
    );

    if (href !== undefined) {
      return (
        <a
          ref={ref as unknown as Ref<HTMLAnchorElement>}
          href={href}
          target={target}
          rel={rel}
          aria-disabled={isDisabled || undefined}
          aria-busy={loading || undefined}
          className={classes}
          {...(rest as unknown as AnchorHTMLAttributes<HTMLAnchorElement>)}
        >
          {children}
        </a>
      );
    }

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        className={classes}
        {...rest}
      >
        {children}
      </button>
    );
  },
);
