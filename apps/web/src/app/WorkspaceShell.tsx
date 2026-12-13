import { useEffect, useId, useState, type ReactNode } from "react";

export function Brand() {
  return (
    <div className="brand" role="img" aria-label="Orilla">
      <img
        className="brand-logo brand-logo-light"
        src="/brand/orilla-logo-teal.svg"
        width="143"
        height="32"
        alt=""
      />
      <img
        className="brand-logo brand-logo-dark"
        src="/brand/orilla-logo-white.svg"
        width="143"
        height="32"
        alt=""
      />
    </div>
  );
}

export function NavigationIcon({ name }: { name: string }) {
  const paths: Record<string, ReactNode> = {
    library: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="1" />
        <path d="M3 9h18M3 15h18M8 4v5m8-5v5M8 15v5m8-5v5" />
      </>
    ),
    analytics: (
      <>
        <path d="M4 20V12h4v8m4 0V7h4v13m4 0V3" />
      </>
    ),
    usage: (
      <>
        <path d="M12 3v9h9" />
        <path d="M20.7 15A9 9 0 1 1 9 3.5" />
      </>
    ),
    environments: (
      <>
        <rect x="3" y="4" width="18" height="6" rx="1" />
        <rect x="3" y="14" width="18" height="6" rx="1" />
        <path d="M7 7h1m-1 10h1" />
      </>
    ),
    team: (
      <>
        <circle cx="9" cy="8" r="3" />
        <path d="M3 21v-3a6 6 0 0 1 12 0v3m1-16a3 3 0 0 1 0 6m3 4a5 5 0 0 1 2 4v2" />
      </>
    ),
    tokens: (
      <>
        <circle cx="8" cy="9" r="5" />
        <path d="m12 13 9 9m-4-4 3-3m-6 0 3-3" />
      </>
    ),
    webhooks: (
      <>
        <circle cx="5" cy="12" r="3" />
        <circle cx="19" cy="5" r="3" />
        <circle cx="19" cy="19" r="3" />
        <path d="m8 11 8-5m-8 7 8 5" />
      </>
    ),
    account: (
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 22v-2a8 8 0 0 1 16 0v2" />
      </>
    ),
  };
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.library}
    </svg>
  );
}

export function WorkspaceShell({
  children,
  navigation,
  context,
  sessionName,
  disconnect,
  busy = false,
}: {
  children: ReactNode;
  navigation: ReactNode;
  context?: ReactNode;
  sessionName?: string;
  disconnect: () => void;
  busy?: boolean;
}) {
  const [open, setOpen] = useState(
    () => window.matchMedia("(min-width: 901px)").matches,
  );
  const navId = useId();
  useEffect(() => {
    const viewport = window.matchMedia("(min-width: 901px)");
    const adapt = (event: MediaQueryListEvent) => setOpen(event.matches);
    viewport.addEventListener("change", adapt);
    return () => viewport.removeEventListener("change", adapt);
  }, []);
  return (
    <div
      className={`workspace ${open ? "navigation-open" : "navigation-closed"}`}
    >
      <a href="#workspace-content" className="skip-link">
        Skip to content
      </a>
      <header className="workspace-topbar">
        <div className="topbar-brand">
          <button
            className="navigation-toggle"
            type="button"
            aria-label={open ? "Hide navigation" : "Show navigation"}
            aria-expanded={open}
            aria-controls={navId}
            onClick={() => setOpen((v) => !v)}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </button>
          <Brand />
        </div>
        {context ?? (
          <span className="topbar-connection">Library connected</span>
        )}
        <span className="topbar-user" title={sessionName}>
          {sessionName ?? "API key access"}
        </span>
      </header>
      <aside className="sidebar" id={navId}>
        <nav aria-label="Main navigation">{navigation}</nav>
        <div className="sidebar-bottom">
          <span className="session-status">
            <span className="connection-dot" />
            {sessionName ?? "Workspace connected"}
          </span>
          <button
            className="sidebar-disconnect"
            onClick={disconnect}
            disabled={busy}
          >
            {sessionName ? "Sign out" : "Disconnect"}
          </button>
        </div>
      </aside>
      {children}
    </div>
  );
}
