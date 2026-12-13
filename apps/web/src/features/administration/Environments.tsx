import { useSession } from "../../app/SessionProvider";
import { ManagedAdministrationNotice } from "./ManagedAdministrationNotice";
import { useState } from "react";
import {
  dashboardApi,
  json,
  type Organization,
} from "../../shared/api/dashboard-client";
import { roleNames } from "./formatters";
import type { Refresh } from "./types";
import { Header, Notice } from "./Controls";
import { useAction } from "./useAction";
import { EnvironmentQuotas } from "./EnvironmentQuotas";

export function Environments({
  organization,
  refresh,
}: {
  organization?: Organization;
  refresh: Refresh;
}) {
  const { administration, administrationError, refreshAdministration } =
    useSession();
  const action = useAction(),
    [name, setName] = useState(""),
    [orgName, setOrgName] = useState(""),
    [quotaEnvironment, setQuotaEnvironment] = useState<string>();
  return (
    <>
      <Header
        title="Organizations and environments"
        description="Separate videos, credentials, and integrations by project."
      />
      <Notice error={action.error} />
      <ManagedAdministrationNotice
        policy={administration}
        error={administrationError}
        retry={refreshAdministration}
      />
      {organization && (
        <section className="admin-section">
          <h2>{organization.name}</h2>
          <p className="field-help">
            Your role: {roleNames[organization.role]}
          </p>
          <div className="management-list">
            {organization.environments.map((env) => (
              <div key={env.id}>
                <div className="management-row">
                  <div>
                    <strong>{env.name}</strong>
                    <code>{env.id}</code>
                  </div>
                  <button
                    className="secondary"
                    onClick={() =>
                      void action.run(() => refresh(organization.id, env.id))
                    }
                  >
                    Select environment
                  </button>
                  <button
                    className="secondary"
                    aria-expanded={quotaEnvironment === env.id}
                    aria-controls={`environment-quotas-${env.id}`}
                    onClick={() =>
                      setQuotaEnvironment(
                        quotaEnvironment === env.id ? undefined : env.id,
                      )
                    }
                  >
                    {quotaEnvironment === env.id
                      ? "Hide limits"
                      : "Usage limits"}
                  </button>
                </div>
                {quotaEnvironment === env.id && (
                  <div id={`environment-quotas-${env.id}`}>
                    <EnvironmentQuotas
                      key={env.id}
                      environmentId={env.id}
                      managed={administration?.mode === "managed"}
                      canEdit={
                        organization.role === "admin" &&
                        administration?.canEditQuotas === true
                      }
                    />
                  </div>
                )}
              </div>
            ))}
            {organization.environments.length === 0 && (
              <p className="empty-inline">
                {administration?.canCreateEnvironments
                  ? "There are no environments yet. Create one to start uploading videos."
                  : "There are no environments yet. Contact your service provider to provision one."}
              </p>
            )}
          </div>
          {organization.role === "admin" &&
            administration?.canCreateEnvironments && (
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void action.run(async () => {
                    const env = await dashboardApi<{ id: string }>(
                      `/organizations/${organization.id}/environments`,
                      json("POST", { name }),
                    );
                    setName("");
                    await refresh(organization.id, env.id);
                  });
                }}
              >
                <label>
                  Environment name
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                    maxLength={120}
                    placeholder="Development, production…"
                  />
                </label>
                <button className="primary" disabled={action.busy}>
                  Create environment
                </button>
              </form>
            )}
        </section>
      )}
      {administration?.canCreateOrganizations && (
        <section className="admin-section">
          <h2>New organization</h2>
          <p>Group environments for another team or business.</p>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                const org = await dashboardApi<{ id: string }>(
                  "/organizations",
                  json("POST", { name: orgName }),
                );
                setOrgName("");
                await refresh(org.id);
              });
            }}
          >
            <label>
              Organization name
              <input
                required
                maxLength={120}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
              />
            </label>
            <button className="secondary" disabled={action.busy}>
              Create organization
            </button>
          </form>
        </section>
      )}
    </>
  );
}
