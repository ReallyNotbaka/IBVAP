import { memo, useId, useState, type KeyboardEvent } from "react";
import { GlassButton } from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { AlertTriangleIcon, CloseIcon } from "../Icons";

export interface PortAllowlistFieldProps {
  ports: number[];
  defaultPorts: number[];
  highlightPort?: number | null;
  disabled?: boolean;
  onChangePorts: (nextPorts: number[]) => Promise<void> | void;
  title?: string;
  description?: string;
}

export const PortAllowlistField = memo(function PortAllowlistField({
  ports,
  defaultPorts,
  highlightPort = null,
  disabled = false,
  onChangePorts,
  title = "Allowed stream ports",
  description = "Connections on ports outside this list are blocked by the server SSRF check.",
}: PortAllowlistFieldProps) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const isModified =
    ports.length !== defaultPorts.length ||
    ports.some((p, idx) => p !== defaultPorts[idx]);

  const parseValidPort = (raw: string): number | null => {
    const clean = raw.trim();
    if (!/^\d{1,5}$/.test(clean)) return null;
    const n = Number(clean);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  };

  const commitUpdate = async (next: number[]) => {
    setBusy(true);
    setError("");
    try {
      await onChangePorts(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update allowed ports.");
    } finally {
      setBusy(false);
    }
  };

  const handleAddPort = async () => {
    if (disabled || busy) return;
    const parsed = parseValidPort(draft);
    if (parsed === null) {
      setError("Enter a valid TCP port from 1 to 65535.");
      return;
    }
    if (ports.includes(parsed)) {
      setDraft("");
      setError("");
      return;
    }
    const next = [...ports, parsed].sort((a, b) => a - b);
    await commitUpdate(next);
    setDraft("");
  };

  const handleRemovePort = async (target: number) => {
    if (disabled || busy) return;
    const next = ports.filter((p) => p !== target);
    await commitUpdate(next);
  };

  const handleReset = async () => {
    if (disabled || busy) return;
    await commitUpdate([...defaultPorts].sort((a, b) => a - b));
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleAddPort();
    }
  };

  return (
    <div className="ui-well p-3.5 space-y-3" data-testid="port-allowlist-editor">
      <div className="flex items-start justify-between gap-3">
        <div>
          <label htmlFor={inputId} className="block text-xs font-semibold text-[var(--ink-strong)]">
            {title}
          </label>
          <p id={hintId} className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
            {description}
          </p>
        </div>
        {isModified && (
          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={disabled || busy}
            className="text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink-strong)] underline underline-offset-4 cursor-pointer shrink-0 disabled:opacity-45"
          >
            Reset defaults
          </button>
        )}
      </div>

      <div className="flex items-center gap-2">
        <GlassInput
          id={inputId}
          name="allowed_port"
          size="md"
          clearable={false}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={5}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={draft}
          disabled={disabled || busy}
          aria-invalid={error ? "true" : "false"}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          onValueChange={(next) => {
            setDraft(next.replace(/\D/g, ""));
            if (error) setError("");
          }}
          onBlur={() => {
            if (draft.trim() && parseValidPort(draft) === null) {
              setError("Enter a valid TCP port from 1 to 65535.");
            }
          }}
          onKeyDown={handleKeyDown}
          placeholder="Add port (e.g. 4444)"
          data-testid="allow-port-input"
          className="flex-1 min-w-0 font-mono"
        />
        <GlassButton
          type="button"
          size="md"
          material="clear"
          onClick={() => void handleAddPort()}
          disabled={disabled || busy}
          data-testid="allow-port-btn"
          className="shrink-0"
        >
          {busy ? "Saving..." : "Allow port"}
        </GlassButton>
      </div>

      {error && (
        <p
          id={errorId}
          role="alert"
          className="flex items-center gap-1.5 text-[11px] text-[var(--signal)]"
        >
          <AlertTriangleIcon className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      {ports.length === 0 ? (
        <p className="text-[11px] text-[var(--ink-muted)]">
          No stream ports allowed. Add a port above or reset defaults.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-1.5" aria-label={`${title} list`}>
          {ports.map((p) => {
            const isHighlighted = highlightPort === p;
            return (
              <li key={p}>
                <span
                  className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-[var(--r-badge)] border text-[11px] font-mono transition-colors ${
                    isHighlighted
                      ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)] font-semibold"
                      : "bg-[var(--bg-elevated)] border-[var(--line)] text-[var(--ink)]"
                  }`}
                >
                  <span>:{p}</span>
                  <button
                    type="button"
                    onClick={() => void handleRemovePort(p)}
                    disabled={disabled || busy}
                    aria-label={`Remove port ${p}`}
                    data-testid={`remove-port-${p}`}
                    className="inline-flex items-center justify-center w-4 h-4 rounded-[3px] text-[var(--ink-subtle)] hover:text-[var(--signal)] hover:bg-[var(--signal-soft)] cursor-pointer disabled:opacity-40"
                  >
                    <CloseIcon className="w-2.5 h-2.5" />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
