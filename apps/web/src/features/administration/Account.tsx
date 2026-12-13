import { useState } from "react";
import {
  dashboardApi,
  json,
  setCsrf,
  type User,
} from "../../shared/api/dashboard-client";
import { AccountMfa } from "./AccountMfa";
import { Header, Notice } from "./Controls";
import { useAction } from "./useAction";

export function Account({ user }: { user: User }) {
  const [currentPassword, setCurrent] = useState(""),
    [newPassword, setNew] = useState(""),
    [success, setSuccess] = useState(false);
  const action = useAction();
  return (
    <>
      <Header title="My account" description={`${user.name} · ${user.email}`} />
      <AccountMfa key={user.id} userId={user.id} />
      <Notice error={action.error} />
      <section className="admin-section">
        <h2>Change password</h2>
        <p>This will end your other sessions.</p>
        <form
          className="stack-form"
          onSubmit={(e) => {
            e.preventDefault();
            setSuccess(false);
            void action.run(async () => {
              const r = await dashboardApi<{ csrf: string }>(
                "/password",
                json("POST", { currentPassword, newPassword }),
              );
              setCsrf(r.csrf);
              setCurrent("");
              setNew("");
              setSuccess(true);
            });
          }}
        >
          <label>
            Current password
            <input
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </label>
          <label>
            New password
            <input
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={256}
              value={newPassword}
              onChange={(e) => setNew(e.target.value)}
            />
          </label>
          <p className="field-help">Use at least 12 characters.</p>
          <button className="primary" disabled={action.busy}>
            Change password
          </button>
          {success && (
            <p role="status" className="success">
              Password updated.
            </p>
          )}
        </form>
      </section>
    </>
  );
}
