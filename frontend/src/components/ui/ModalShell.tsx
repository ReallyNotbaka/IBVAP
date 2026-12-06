import { useEffect, useId, useRef, type ReactNode } from "react";
import { GlassButton } from "@/components/liquid-glass";
import { CloseIcon } from "../Icons";

export interface ModalShellProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  iconTone?: "default" | "accent" | "signal" | "ok" | "warn";
  badge?: ReactNode;
  headerActions?: ReactNode;
  tabs?: ReactNode;
  footer?: ReactNode;
  maxWidth?: string;
  children: ReactNode;
}

const ICON_TONE_CLASS: Record<NonNullable<ModalShellProps["iconTone"]>, string> = {
  default: "bg-[var(--bg-recessed)] border-[var(--line)] text-[var(--ink-strong)]",
  accent: "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]",
  signal: "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]",
  ok: "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]",
  warn: "bg-[var(--warn-soft)] border-[var(--warn-border)] text-[var(--warn)]",
};

export function ModalShell({
  isOpen,
  onClose,
  title,
  subtitle,
  icon,
  iconTone = "default",
  badge,
  headerActions,
  tabs,
  footer,
  maxWidth = "44rem",
  children,
}: ModalShellProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pressedOutsideRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen) {
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
        previousFocusRef.current = document.activeElement;
      }
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
      if (previousFocusRef.current && previousFocusRef.current.isConnected) {
        previousFocusRef.current.focus();
      }
      previousFocusRef.current = null;
    }
  }, [isOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };

    dialog.addEventListener("cancel", handleCancel);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
    };
  }, [onClose]);

  if (!isOpen) return null;

  const isOutsideDialog = (clientX: number, clientY: number) => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    );
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      className="ui-dialog modal-content-animate"
      style={{ ["--dialog-max-w" as string]: maxWidth }}
      onPointerDown={(e) => {
        e.stopPropagation();
        pressedOutsideRef.current =
          e.target === dialogRef.current && isOutsideDialog(e.clientX, e.clientY);
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        if (
          e.target === dialogRef.current &&
          pressedOutsideRef.current &&
          isOutsideDialog(e.clientX, e.clientY)
        ) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-4 border-b border-[var(--line)] bg-[var(--bg-surface)] px-5 py-4 sm:px-6">
        <div className="flex items-start gap-3 min-w-0">
          {icon && (
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--r-control)] border ${ICON_TONE_CLASS[iconTone]}`}
            >
              {icon}
            </div>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1
                id={titleId}
                className="text-base sm:text-lg font-bold tracking-tight text-[var(--ink-strong)] leading-snug"
              >
                {title}
              </h1>
              {badge}
            </div>
            {subtitle && (
              <p className="mt-0.5 text-xs text-[var(--ink-muted)] leading-relaxed">
                {subtitle}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {headerActions}
          <GlassButton
            type="button"
            size="sm"
            material="clear"
            onClick={onClose}
            aria-label="Close"
            title="Close"
            className="w-8 !px-0"
          >
            <CloseIcon className="w-4 h-4" />
          </GlassButton>
        </div>
      </div>

      {tabs && (
        <div className="border-b border-[var(--line)] bg-[var(--bg-surface)] px-5 py-2.5 sm:px-6">{tabs}</div>
      )}

      <div className="flex-1 overflow-y-auto px-5 py-4 sm:px-6 sm:py-5">
        {children}
      </div>

      {footer && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] bg-[var(--bg-surface)] px-5 py-3.5 sm:px-6">
          {footer}
        </div>
      )}
    </dialog>
  );
}
