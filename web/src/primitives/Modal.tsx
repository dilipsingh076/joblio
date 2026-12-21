import { createPortal } from "react-dom";
import { useEffect, useId, type ReactNode } from "react";
import { cx } from "./cx";
import {
  IconButton,
  type IconButtonSize,
  type IconButtonVariant,
} from "./IconButton";

export type ModalSize = "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | "4xl";
export type ModalLayout = "split" | "padded";

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  description?: ReactNode;
  headerRight?: ReactNode;
  footer?: ReactNode;
  size?: ModalSize;
  layout?: ModalLayout;
  headerAlign?: "start" | "center";
  ariaLabel?: string;
  closeDisabled?: boolean;
  closeOnEscape?: boolean;
  closeOnOverlayClick?: boolean;
  showCloseButton?: boolean;
  closeTitle?: string;
  closeIcon?: ReactNode;
  closeButtonVariant?: IconButtonVariant;
  closeButtonSize?: IconButtonSize;
  lockScroll?: boolean;
  portal?: boolean;
  overlayClassName?: string;
  className?: string;
  headerClassName?: string;
  titleClassName?: string;
  descriptionClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  children?: ReactNode;
}

const SIZE_CLASSES: Record<ModalSize, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-xl",
  "2xl": "max-w-2xl",
  "3xl": "max-w-3xl",
  "4xl": "max-w-4xl",
};

const HEADER_PADDING_CLASSES: Record<ModalLayout, string> = {
  split: "px-6 py-4",
  padded: "px-6 pt-6",
};

const BODY_PADDING_CLASSES: Record<ModalLayout, string> = {
  split: "",
  padded: "px-6 pb-6 pt-4",
};

const FOOTER_CLASSES: Record<ModalLayout, string> = {
  split:
    "px-6 py-4 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end gap-2.5 shrink-0",
  padded:
    "px-6 pb-6 pt-2 flex items-center justify-end gap-2 shrink-0",
};

export function Modal({
  open,
  onClose,
  title,
  description,
  headerRight,
  footer,
  size = "md",
  layout = "split",
  headerAlign = "start",
  ariaLabel,
  closeDisabled = false,
  closeOnEscape = true,
  closeOnOverlayClick = true,
  showCloseButton = true,
  closeTitle,
  closeIcon,
  closeButtonVariant = "ghost",
  closeButtonSize = "sm",
  lockScroll = true,
  portal = true,
  overlayClassName,
  className,
  headerClassName,
  titleClassName,
  descriptionClassName = "text-xs text-slate-500 mt-1",
  bodyClassName,
  footerClassName,
  children,
}: ModalProps) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && closeOnEscape && !closeDisabled) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    const prevOverflow = lockScroll ? document.body.style.overflow : "";
    if (lockScroll) {
      document.body.style.overflow = "hidden";
    }

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (lockScroll) {
        document.body.style.overflow = prevOverflow;
      }
    };
  }, [open, onClose, closeOnEscape, closeDisabled, lockScroll]);

  if (!open) return null;

  const hasHeader =
    title !== undefined ||
    description !== undefined ||
    headerRight !== undefined ||
    showCloseButton;

  const handleOverlayClick = () => {
    if (closeOnOverlayClick && !closeDisabled) {
      onClose();
    }
  };

  const resolvedTitleClass =
    titleClassName ??
    (layout === "padded"
      ? "text-lg font-black text-slate-900"
      : "text-lg font-black text-slate-900 tracking-tight");

  const content = (
    <div
      className={cx(
        "fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4",
        overlayClassName,
      )}
      onClick={handleOverlayClick}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title !== undefined ? titleId : undefined}
        aria-label={title === undefined ? ariaLabel : undefined}
        className={cx(
          "w-full bg-white rounded-3xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]",
          SIZE_CLASSES[size],
          className,
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {hasHeader && (
          <div
            className={cx(
              HEADER_PADDING_CLASSES[layout],
              headerAlign === "center"
                ? "flex items-center justify-between gap-3 shrink-0"
                : "flex items-start justify-between gap-3 shrink-0",
              headerClassName,
            )}
          >
            <div className="min-w-0">
              {title !== undefined && (
                <h2 id={titleId} className={resolvedTitleClass}>
                  {title}
                </h2>
              )}
              {description !== undefined && (
                <p className={descriptionClassName}>{description}</p>
              )}
            </div>
            {(headerRight !== undefined || showCloseButton) && (
              <div className="flex items-center gap-1 shrink-0">
                {headerRight}
                {showCloseButton && (
                  <IconButton
                    variant={closeButtonVariant}
                    size={closeButtonSize}
                    onClick={onClose}
                    disabled={closeDisabled}
                    aria-label="Close"
                    title={closeTitle}
                  >
                    {closeIcon ?? (
                      <svg
                        className="w-5 h-5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M6 18L18 6M6 6l12 12"
                        />
                      </svg>
                    )}
                  </IconButton>
                )}
              </div>
            )}
          </div>
        )}
        <div
          className={cx(
            "flex-1 overflow-y-auto",
            BODY_PADDING_CLASSES[layout],
            bodyClassName,
          )}
        >
          {children}
        </div>
        {footer !== undefined && (
          <div className={cx(FOOTER_CLASSES[layout], footerClassName)}>
            {footer}
          </div>
        )}
      </div>
    </div>
  );

  if (portal && typeof document !== "undefined") {
    return createPortal(content, document.body);
  }
  return content;
}
