import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportClientError } from "../lib/errorReporting";

/**
 * Last line of defence above the router and providers: if something outside a page crashes
 * (a provider, the router itself), people see a way out instead of a blank white screen.
 * Plain markup only, so it works even when the component library is what broke.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportClientError(error, "boundary", info.componentStack ?? undefined);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" style={{ maxWidth: 420, margin: "15vh auto", padding: 24, textAlign: "center", fontFamily: "system-ui, sans-serif" }}>
        <h1 style={{ fontSize: 18, fontWeight: 600 }}>Clearline hit a problem</h1>
        <p style={{ marginTop: 8, fontSize: 14, opacity: 0.75 }}>Your data is safe. Reload the page to carry on. If it keeps happening, sign out and back in.</p>
        <button type="button" onClick={() => window.location.reload()} style={{ marginTop: 16, padding: "8px 16px", borderRadius: 6, border: "1px solid currentColor", background: "transparent", color: "inherit", cursor: "pointer" }}>
          Reload
        </button>
      </div>
    );
  }
}
