import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Check, Copy } from "./Icons";

export interface CopyButtonProps {
  value: string;
  label: string;
  copiedLabel?: string;
  className?: string;
  testId?: string;
}

const COPIED_RESET_MS = 1500;

async function copyToClipboard(value: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to legacy execCommand copy fallback when available.
    }
  }

  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false;
  }

  const previousActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousActive?.focus({ preventScroll: true });
  }
}

export function CopyButton({
  value,
  label,
  copiedLabel = "Copied",
  className,
  testId,
}: CopyButtonProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const handleClick = useCallback(async (): Promise<void> => {
    const ok = await copyToClipboard(value);
    if (!mountedRef.current || !ok) return;
    setCopied(true);
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = window.setTimeout(() => {
      resetTimerRef.current = null;
      if (mountedRef.current) setCopied(false);
    }, COPIED_RESET_MS);
  }, [value]);

  const activeLabel = copied ? copiedLabel : label;
  const buttonClass = [
    "copy-button",
    copied ? "copy-button-copied" : "",
    className ?? "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");

  return (
    <button
      type="button"
      className={buttonClass}
      aria-label={activeLabel}
      title={activeLabel}
      data-testid={testId}
      data-copied={copied ? "true" : "false"}
      onClick={() => void handleClick()}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}
