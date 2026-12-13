import { useSearchParams, useMatches } from "react-router";
import { Analytics } from "../features/analytics/Analytics";
import { Usage } from "../features/usage/Usage";
import { Administration } from "../features/administration/Administration";
import { PageFrame, useScope } from "./WorkspaceProvider";
export function AnalyticsPage() {
  const scope = useScope(),
    [query] = useSearchParams();
  const id = query.get("video");
  return (
    <PageFrame>
      <Analytics
        key={scope.environmentId}
        environmentId={scope.environmentId}
        canWrite={scope.organization?.role !== "viewer"}
        initialVideo={id ? { id, title: query.get("title") ?? id } : undefined}
      />
    </PageFrame>
  );
}
export function UsagePage() {
  const scope = useScope();
  return (
    <PageFrame>
      <Usage key={scope.environmentId} environmentId={scope.environmentId} />
    </PageFrame>
  );
}
export function AdministrationPage() {
  const scope = useScope(),
    matches = useMatches(),
    handle = matches.at(-1)?.handle as { page: string },
    page = handle.page;
  return (
    <PageFrame>
      <Administration
        key={`${scope.organizationId}:${scope.environmentId}:${page}`}
        tab={page ?? "environments"}
        organization={scope.organization}
        environmentId={scope.environmentId}
        user={scope.user}
        refresh={scope.refresh}
      />
    </PageFrame>
  );
}
