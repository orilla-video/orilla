import {
  createBrowserRouter,
  Link,
  Navigate,
  RouterProvider,
} from "react-router";
import { SessionProvider } from "./SessionProvider";
import {
  DefaultWorkspace,
  ScopeLayout,
  WorkspaceProvider,
  WorkspaceSetup,
} from "./WorkspaceProvider";
import { LoginPage } from "../features/auth/LoginPage";
import { InvitationPage } from "../features/auth/InvitationPage";
import { PasswordRecovery } from "../features/auth/PasswordRecovery";
import { LibraryPage } from "../features/library/LibraryPage";
import { AnalyticsPage, UsagePage, AdministrationPage } from "./route-pages";

function NotFound() {
  return (
    <main className="main">
      <h1>Page not found</h1>
      <p>Check the address or return to your workspace.</p>
      <Link to="/">Go to home</Link>
    </main>
  );
}
// HTTP/API endpoints remain on the server; this table owns browser navigation.
const router = createBrowserRouter([
  {
    Component: SessionProvider,
    children: [
      { path: "login", Component: LoginPage },
      { path: "forgot-password", Component: PasswordRecovery },
      { path: "reset-password", Component: PasswordRecovery },
      { path: "invite", Component: InvitationPage },
      {
        path: "/",
        Component: WorkspaceProvider,
        children: [
          { index: true, Component: DefaultWorkspace },
          { path: "setup", Component: WorkspaceSetup },
          {
            path: "organizations/:organizationId/environments/:environmentId",
            Component: ScopeLayout,
            children: [
              { index: true, element: <Navigate to="library" replace /> },
              { path: "library/:assetId?", Component: LibraryPage },
              { path: "analytics", Component: AnalyticsPage },
              { path: "usage", Component: UsagePage },
              ...["environments", "team", "tokens", "webhooks", "account"].map(
                (page) => ({
                  path: page,
                  element: <AdministrationPage key={page} />,
                  handle: { page },
                }),
              ),
              { path: "*", Component: NotFound },
            ],
          },
          { path: "*", Component: NotFound },
        ],
      },
    ],
  },
]);
export default function App() {
  return <RouterProvider router={router} />;
}
