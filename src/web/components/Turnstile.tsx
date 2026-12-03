import { useEffect, useRef, useState } from "react";

declare global {
  interface Window {
    turnstile?: {
      render: (
        el: HTMLElement,
        opts: {
          sitekey: string;
          callback: (t: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: () => void;
          "timeout-callback"?: () => void;
        },
      ) => string;
      reset: (id?: string) => void;
      remove?: (id?: string) => void;
    };
  }
}

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/**
 * Shared Cloudflare Turnstile widget.
 * `resetKey` increments after a failed submit: tokens are single-use, so the widget issues a fresh one.
 */
export function Turnstile({
  siteKey,
  onToken,
  resetKey = 0,
}: {
  siteKey: string;
  onToken: (t: string | null) => void;
  resetKey?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      ref.current.replaceChildren();
      widget.current = window.turnstile.render(ref.current, {
        sitekey: siteKey,
        callback: (t) => {
          setFailed(false);
          onTokenRef.current(t);
        },
        "expired-callback": () => onTokenRef.current(null),
        "timeout-callback": () => {
          onTokenRef.current(null);
          setFailed(true);
        },
        "error-callback": () => {
          onTokenRef.current(null);
          setFailed(true);
        },
      });
    };
    const onScriptError = () => {
      if (cancelled) return;
      onTokenRef.current(null);
      setFailed(true);
    };
    if (window.turnstile) {
      render();
      return () => {
        cancelled = true;
      };
    }
    let script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
    if (!script) {
      script = document.createElement("script");
      script.src = TURNSTILE_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    const el = script;
    el.addEventListener("load", render);
    el.addEventListener("error", onScriptError);
    return () => {
      cancelled = true;
      el.removeEventListener("load", render);
      el.removeEventListener("error", onScriptError);
    };
  }, [siteKey, retryCount]);

  useEffect(() => {
    if (resetKey > 0 && widget.current && window.turnstile) {
      setFailed(false);
      onTokenRef.current(null);
      window.turnstile.reset(widget.current);
    }
  }, [resetKey]);

  const retry = () => {
    setFailed(false);
    onTokenRef.current(null);
    if (widget.current && window.turnstile) {
      window.turnstile.reset(widget.current);
      return;
    }
    document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`)?.remove();
    setRetryCount((n) => n + 1);
  };

  return (
    <div className="space-y-1.5">
      <div ref={ref} className="min-h-[65px]" />
      {failed && (
        <p role="alert" className="text-xs text-danger">
          Verification check didn&apos;t load. Check ad blockers or your connection, then{" "}
          <button type="button" onClick={retry} className="underline hover:opacity-80">
            try again
          </button>
          .
        </p>
      )}
    </div>
  );
}
