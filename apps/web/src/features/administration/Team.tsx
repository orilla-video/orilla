import { useEffect, useState } from "react";
import {
  dashboardApi,
  json,
  type Organization,
  type User,
} from "../../shared/api/dashboard-client";
import { roleNames, date } from "./formatters";
import type { Refresh } from "./types";
import { Header, Notice, Secret, Confirm } from "./Controls";
import { useAction } from "./useAction";

export function Team({
  organization,
  refresh,
}: {
  organization: Organization;
  refresh: Refresh;
}) {
  type Member = User & { role: keyof typeof roleNames };
  type Invitation = {
    id: string;
    email: string;
    role: keyof typeof roleNames;
    expires_at: string;
    accepted_at: string | null;
  };
  const [members, setMembers] = useState<Member[]>([]),
    [invites, setInvites] = useState<Invitation[]>([]),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("member"),
    [link, setLink] = useState("");
  const action = useAction();
  const path = `/organizations/${organization.id}`,
    admin = organization.role === "admin";
  const load = async () => {
    setMembers(
      (await dashboardApi<{ data: Member[] }>(`${path}/members`)).data,
    );
    if (admin)
      setInvites(
        (await dashboardApi<{ data: Invitation[] }>(`${path}/invitations`))
          .data,
      );
  };
  useEffect(() => {
    void action.run(load);
  }, [path]);
  return (
    <>
      <Header
        title="Team"
        description={`Members and permissions for ${organization.name}.`}
      />
      <Notice error={action.error} />
      {link && (
        <Secret
          title="Invitation link"
          value={link}
          onDismiss={() => setLink("")}
        />
      )}
      <section className="admin-section">
        <h2>Members</h2>
        <div className="management-list">
          {members.map((member) => (
            <div className="management-row" key={member.id}>
              <div>
                <strong>{member.name}</strong>
                <span>{member.email}</span>
              </div>
              {admin ? (
                <div className="row-actions">
                  <label>
                    <span className="sr-only">Role for {member.email}</span>
                    <select
                      value={member.role}
                      disabled={action.busy}
                      onChange={(e) =>
                        void action.run(async () => {
                          await dashboardApi(
                            `${path}/members/${member.id}`,
                            json("PATCH", { role: e.target.value }),
                          );
                          await load();
                          await refresh();
                        })
                      }
                    >
                      {Object.entries(roleNames).map(([value, label]) => (
                        <option value={value} key={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Confirm
                    label="Remove member"
                    question={`Remove access for ${member.email}?`}
                    disabled={action.busy}
                    onConfirm={() =>
                      action.run(async () => {
                        await dashboardApi(
                          `${path}/members/${member.id}`,
                          json("DELETE"),
                        );
                        await load();
                        await refresh();
                      })
                    }
                  />
                </div>
              ) : (
                <span>{roleNames[member.role]}</span>
              )}
            </div>
          ))}
        </div>
      </section>
      {admin && (
        <>
          <section className="admin-section">
            <h2>Invite someone</h2>
            <p>Share the generated link. It expires in seven days.</p>
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void action.run(async () => {
                  const invite = await dashboardApi<{ url: string }>(
                    `${path}/invitations`,
                    json("POST", { email, role }),
                  );
                  setLink(invite.url);
                  setEmail("");
                  await load();
                });
              }}
            >
              <label>
                Invitee email
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <label>
                Role
                <select
                  aria-label="Invitation role"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                >
                  {Object.entries(roleNames).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <button className="primary" disabled={action.busy}>
                Create invitation
              </button>
            </form>
          </section>
          <section className="admin-section">
            <h2>Invitations</h2>
            {!invites.length ? (
              <p className="empty-inline">There are no invitations yet.</p>
            ) : (
              <div className="management-list">
                {invites.map((invite) => (
                  <div className="management-row" key={invite.id}>
                    <div>
                      <strong>{invite.email}</strong>
                      <span>
                        {roleNames[invite.role]} ·{" "}
                        {invite.accepted_at
                          ? "Accepted"
                          : new Date(invite.expires_at) < new Date()
                            ? "Expired"
                            : `Expires ${date(invite.expires_at)}`}
                      </span>
                    </div>
                    {!invite.accepted_at && (
                      <Confirm
                        label="Revoke invitation"
                        question="The link will stop working."
                        disabled={action.busy}
                        onConfirm={() =>
                          action.run(async () => {
                            await dashboardApi(
                              `${path}/invitations/${invite.id}`,
                              json("DELETE"),
                            );
                            await load();
                          })
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
