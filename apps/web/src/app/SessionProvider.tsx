import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Outlet } from "react-router";
import {
  dashboardApi,
  setCsrf,
  type User,
} from "../shared/api/dashboard-client";

export type AdministrationCapabilities = {
  mode: "standalone" | "managed";
  canCreateOrganizations: boolean;
  canCreateEnvironments: boolean;
  canEditQuotas: boolean;
};
type Session = {
  administration: AdministrationCapabilities | null;
  administrationError: string;
  refreshAdministration: () => void;
  user: User | null;
  checking: boolean;
  sessionError: string;
  setUser: (user: User | null) => void;
  restore: () => Promise<void>;
};
const SessionContext = createContext<Session | null>(null);
export function useSession() {
  const session = useContext(SessionContext);
  if (!session) throw Error("SessionProvider is required");
  return session;
}
export function SessionProvider() {
  const [user, setCurrentUser] = useState<User | null>(null),
    [checking, setChecking] = useState(true),
    [sessionError, setSessionError] = useState("");
  const generation = useRef(0);
  const [administrationState, setAdministrationState] = useState<{
    userId: string;
    generation: number;
    data: AdministrationCapabilities | null;
    error: string;
  }>();
  const [administrationAttempt, setAdministrationAttempt] = useState(0);
  const sessionGeneration = generation.current;
  const refreshAdministration = useCallback(() => {
    setAdministrationState(undefined);
    setAdministrationAttempt((attempt) => attempt + 1);
  }, []);
  useEffect(() => {
    if (!user) return;
    const userId = user.id,
      version = generation.current;
    let active = true;
    void dashboardApi<AdministrationCapabilities>("/capabilities")
      .then((data) => {
        if (
          !["standalone", "managed"].includes(data.mode) ||
          [
            data.canCreateOrganizations,
            data.canCreateEnvironments,
            data.canEditQuotas,
          ].some((value) => value !== (data.mode === "standalone"))
        )
          throw Error(
            "Administration permissions unavailable. Retry to continue.",
          );
        if (active && version === generation.current)
          setAdministrationState({
            userId,
            generation: version,
            data,
            error: "",
          });
      })
      .catch((error: Error) => {
        if (active && version === generation.current)
          setAdministrationState({
            userId,
            generation: version,
            data: null,
            error: error.message,
          });
      });
    return () => {
      active = false;
    };
  }, [user?.id, sessionGeneration, administrationAttempt]);
  const currentAdministration =
    administrationState?.userId === user?.id &&
    administrationState?.generation === sessionGeneration
      ? administrationState
      : undefined;
  const setUser = useCallback((next: User | null) => {
    generation.current++;
    setCurrentUser(next);
    setChecking(false);
    if (next) setSessionError("");
  }, []);
  const restore = useCallback(async () => {
    const current = ++generation.current;
    try {
      const response = await dashboardApi<{ user: User; csrf: string }>(
        "/session",
      );
      if (current !== generation.current) return;
      setCsrf(response.csrf);
      setCurrentUser(response.user);
    } catch {
      if (current === generation.current) setCurrentUser(null);
    } finally {
      if (current === generation.current) setChecking(false);
    }
  }, []);
  useEffect(() => {
    void restore();
    const expire = () => {
      generation.current++;
      setUser(null);
      setCsrf("");
      setSessionError("Your session expired. Sign in again.");
      setChecking(false);
    };
    window.addEventListener("orilla-session-expired", expire);
    return () => {
      generation.current++;
      window.removeEventListener("orilla-session-expired", expire);
    };
  }, [restore]);
  return (
    <SessionContext.Provider
      value={{
        user,
        setUser,
        checking,
        sessionError,
        restore,
        administration: currentAdministration?.data ?? null,
        administrationError: currentAdministration?.error ?? "",
        refreshAdministration,
      }}
    >
      <Outlet />
    </SessionContext.Provider>
  );
}
export function SessionLoading() {
  return (
    <main className="session-loading" role="status">
      Loading your workspace…
    </main>
  );
}
