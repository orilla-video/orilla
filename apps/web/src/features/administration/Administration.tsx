import type { Organization, User } from "../../shared/api/dashboard-client";
import type { Refresh } from "./types";
import { Account } from "./Account";
import { Environments } from "./Environments";
import { Team } from "./Team";
import { Tokens } from "./Tokens";
import { Webhooks } from "./Webhooks";

export function Administration({
  tab,
  organization,
  environmentId,
  user,
  refresh,
}: {
  tab: string;
  organization?: Organization;
  environmentId: string;
  user: User;
  refresh: Refresh;
}) {
  if (tab === "account") return <Account user={user} />;
  if (tab === "environments" || !organization)
    return <Environments organization={organization} refresh={refresh} />;
  if (tab === "team")
    return <Team organization={organization} refresh={refresh} />;
  if (!environmentId)
    return <Environments organization={organization} refresh={refresh} />;
  if (tab === "tokens") return <Tokens environmentId={environmentId} />;
  return (
    <Webhooks
      environmentId={environmentId}
      admin={organization.role === "admin"}
    />
  );
}
