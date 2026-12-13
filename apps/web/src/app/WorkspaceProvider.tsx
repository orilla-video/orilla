import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Link,
  NavLink,
  Navigate,
  Outlet,
  useBlocker,
  useNavigate,
  useLocation,
  useSearchParams,
  useParams,
} from "react-router";
import {
  dashboardApi,
  json,
  setCsrf,
  type Organization,
  type User,
} from "../shared/api/dashboard-client";
import { Brand, NavigationIcon, WorkspaceShell } from "./WorkspaceShell";
import { useSession, SessionLoading } from "./SessionProvider";
import { LoginPage } from "../features/auth/LoginPage";
import { Administration } from "../features/administration/Administration";
import { workspacePath, type WorkspacePage } from "./paths";

type WorkspaceState = {
  organizations: Organization[];
  loading: boolean;
  error: string;
  refresh: (org?: string, env?: string) => Promise<void>;
  active: boolean;
  setActive: (active: boolean) => void;
  logoutError: string;
  exit: () => Promise<void>;
  user: User;
};
const Context = createContext<WorkspaceState | null>(null);
export function useWorkspace() {
  const value = useContext(Context);
  if (!value) throw Error("WorkspaceProvider is required");
  return value;
}
export function useScope() {
  const { organizationId, environmentId } = useParams();
  const workspace = useWorkspace();
  const organization = workspace.organizations.find(
    (o) => o.id === organizationId,
  );
  const environment = organization?.environments.find(
    (e) => e.id === environmentId,
  );
  return {
    ...workspace,
    organization,
    environment,
    organizationId: organizationId!,
    environmentId: environmentId!,
  };
}

export function WorkspaceProvider() {
  const { user, checking, setUser } = useSession();
  const navigate = useNavigate();
  const [organizations, setOrganizations] = useState<Organization[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [active, setActive] = useState(false),
    [logoutError, setLogoutError] = useState(""),
    [navigationError, setNavigationError] = useState("");
  const request = useRef(0);
  const refresh = useCallback(
    async (preferredOrg?: string, preferredEnv?: string) => {
      const id = ++request.current;
      setError("");
      try {
        const result = await dashboardApi<{ data: Organization[] }>(
          "/organizations",
        );
        if (id !== request.current) return;
        setOrganizations(result.data);
        if (preferredOrg && preferredEnv)
          navigate(workspacePath(preferredOrg, preferredEnv));
        else if (preferredOrg) {
          const next = result.data.find((o) => o.id === preferredOrg);
          if (next?.environments[0])
            navigate(workspacePath(next.id, next.environments[0].id));
          else if (next)
            navigate(
              "/setup?" + new URLSearchParams({ organization: next.id }),
            );
        }
      } catch (e) {
        if (id === request.current) setError((e as Error).message);
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [navigate],
  );
  useEffect(() => {
    if (!user) {
      request.current++;
      setOrganizations([]);
      setLoading(true);
      return;
    }
    void refresh();
    return () => {
      request.current++;
    };
  }, [user?.id, refresh]);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      active &&
      currentLocation.pathname.split("/").slice(0, 6).join("/") !==
        nextLocation.pathname.split("/").slice(0, 6).join("/"),
  );
  useEffect(() => {
    if (blocker.state === "blocked") {
      setNavigationError(
        "Wait for the upload or import to finish before changing sections.",
      );
      blocker.reset();
    }
  }, [blocker]);
  useEffect(() => {
    if (!active) setNavigationError("");
  }, [active]);
  async function exit() {
    setLogoutError("");
    try {
      await dashboardApi("/logout", json("POST"));
      request.current++;
      setCsrf("");
      setUser(null);
      navigate("/login", { replace: true });
    } catch {
      setLogoutError("Could not sign out. You are still signed in; try again.");
    }
  }
  if (checking) return <SessionLoading />;
  if (!user) return <LoginPage />;
  if (loading) return <SessionLoading />;
  if (error)
    return (
      <main className="main">
        <p role="alert">{error}</p>
        <button onClick={() => void refresh()}>Retry loading</button>
      </main>
    );
  return (
    <Context.Provider
      value={{
        organizations,
        loading,
        error,
        refresh,
        active,
        setActive,
        logoutError,
        exit,
        user,
      }}
    >
      {navigationError && (
        <p role="alert" className="error notice">
          {navigationError}
        </p>
      )}
      <Outlet />
    </Context.Provider>
  );
}
export function DefaultWorkspace() {
  const { organizations } = useWorkspace();
  const org = organizations.find((o) => o.environments.length);
  return (
    <Navigate
      replace
      to={org ? workspacePath(org.id, org.environments[0].id) : "/setup"}
    />
  );
}
export function ScopeLayout() {
  const { organization, environment } = useScope();
  const location = useLocation();
  if (!organization || !environment)
    return (
      <main className="main">
        <h1>Workspace unavailable</h1>
        <p>
          The organization or environment does not exist, or you do not have
          access.
        </p>
        <Link to="/">Back to my workspace</Link>
      </main>
    );
  if (
    location.pathname.replace(/\/+$/, "").endsWith("/tokens") &&
    organization.role !== "admin"
  )
    return (
      <main className="main">
        <h1>Access restricted</h1>
        <p>Only administrators can manage organization tokens.</p>
        <Link to="/">Back to my workspace</Link>
      </main>
    );
  return <Outlet />;
}
export function useWorkspaceChrome() {
  const scope = useScope(),
    navigate = useNavigate(),
    location = useLocation();
  const activePage = location.pathname.split("/")[5] as WorkspacePage;
  const {
    organization,
    organizationId,
    environmentId,
    organizations,
    active,
    user,
    exit,
    logoutError,
  } = scope;
  const pages: Array<[WorkspacePage, string]> = [
    ["library", "Library"],
    ["analytics", "Analytics"],
    ["usage", "Usage"],
    ["environments", "Environments"],
    ["team", "Team"],
    ...(organization?.role === "admin"
      ? [["tokens", "API tokens"] as [WorkspacePage, string]]
      : []),
    ["webhooks", "Webhooks"],
    ["account", "My account"],
  ];
  const navigation = (
    <>
      <p className="nav-group-label">Your content</p>
      {pages.map(([page, label], index) => (
        <div key={page}>
          {index === 3 && <p className="nav-group-label">Workspace</p>}
          <NavLink
            to={
              workspacePath(organizationId, environmentId, page) +
              (page === activePage ? location.search : "")
            }
            className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}
            title={label}
            aria-label={label}
            onClick={(event) => {
              if (active) event.preventDefault();
            }}
            aria-disabled={active || undefined}
          >
            <NavigationIcon name={page} />
            <span className="nav-label">{label}</span>
          </NavLink>
        </div>
      ))}
    </>
  );
  const context = (
    <div className="context-selectors">
      <label>
        Organization
        <select
          aria-label="Organization"
          disabled={active}
          value={organizationId}
          onChange={(e) => {
            const next = organizations.find((o) => o.id === e.target.value);
            if (next?.environments[0])
              navigate(workspacePath(next.id, next.environments[0].id));
            else if (next)
              navigate(
                "/setup?" + new URLSearchParams({ organization: next.id }),
              );
          }}
        >
          {organizations.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Environment
        <select
          aria-label="Environment"
          disabled={active}
          value={environmentId}
          onChange={(e) =>
            navigate(workspacePath(organizationId, e.target.value, activePage))
          }
        >
          {organization?.environments.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
  return {
    ...scope,
    navigation,
    context,
    sessionName: user.name,
    disconnect: () => void exit(),
    busy: active,
    notice: logoutError,
  };
}
export function PageFrame({ children }: { children: ReactNode }) {
  const chrome = useWorkspaceChrome();
  return (
    <WorkspaceShell {...chrome}>
      <main id="workspace-content" className="main admin-main">
        {chrome.logoutError && (
          <p className="error" role="alert">
            {chrome.logoutError}
          </p>
        )}
        {children}
      </main>
    </WorkspaceShell>
  );
}
export function WorkspaceSetup() {
  const { organizations, user, refresh, exit } = useWorkspace();
  const [query, setQuery] = useSearchParams();
  const navigate = useNavigate();
  const organization = query.has("organization")
    ? organizations.find((item) => item.id === query.get("organization"))
    : organizations[0];
  if (query.has("organization") && !organization)
    return (
      <main className="main">
        <h1>Workspace unavailable</h1>
        <Link to="/">Back to my workspace</Link>
      </main>
    );
  return (
    <main className="main admin-main">
      <Brand />
      {organizations.length > 0 && (
        <label>
          Organization
          <select
            value={organization?.id}
            onChange={(event) => {
              const next = organizations.find(
                (item) => item.id === event.target.value,
              )!;
              if (next.environments[0])
                navigate(workspacePath(next.id, next.environments[0].id));
              else setQuery({ organization: next.id });
            }}
          >
            {organizations.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <Administration
        tab="environments"
        organization={organization}
        environmentId=""
        user={user}
        refresh={refresh}
      />
      <button className="text-button" onClick={() => void exit()}>
        Sign out
      </button>
    </main>
  );
}
