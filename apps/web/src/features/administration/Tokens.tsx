import { useEffect, useState } from "react";
import { dashboardApi, json } from "../../shared/api/dashboard-client";
import { date } from "./formatters";
import { Header, Notice, Secret, Confirm } from "./Controls";
import { useAction } from "./useAction";

const packages = [
  {
    name: "@orilla-video/sdk",
    target: "Node.js 22+ · Server",
    command: "npm install @orilla-video/sdk",
  },
  {
    name: "@orilla-video/player",
    target: "React 19 · Browser",
    command: "npm install @orilla-video/player react@^19 react-dom@^19",
  },
];

function PackageSetup() {
  const [message, setMessage] = useState("");
  async function copy(command: string, name: string) {
    try {
      await navigator.clipboard.writeText(command);
      setMessage(`Copied the install command for ${name}.`);
    } catch {
      setMessage("Select the install command and copy it manually.");
    }
  }
  return (
    <details className="package-setup admin-section">
      <summary>Connect your app with npm</summary>
      <p>
        Set <code>ORILLA_API_URL</code> to <code>{window.location.origin}</code>
        . Keep the token ID and secret on your server. Give the player only the
        playback URL and playback ID.
      </p>
      {packages.map(({ name, target, command }) => (
        <div className="management-row" key={name}>
          <div>
            <a
              href={`https://www.npmjs.com/package/${name}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {name}
            </a>
            <span>{target}</span>
            <code>{command}</code>
          </div>
          <button
            type="button"
            className="secondary"
            aria-label={`Copy install command for ${name}`}
            onClick={() => void copy(command, name)}
          >
            Copy command
          </button>
        </div>
      ))}
      <p role="status">{message}</p>
    </details>
  );
}

export function Tokens({ environmentId }: { environmentId: string }) {
  type Token = {
    id: string;
    name: string;
    scopes: string[];
    created_at: string;
    revoked_at: string | null;
  };
  const [tokens, setTokens] = useState<Token[] | null>(null),
    [name, setName] = useState(""),
    [scopes, setScopes] = useState(["video:read"]),
    [secret, setSecret] = useState("");
  const action = useAction();
  const path = `/environments/${environmentId}/tokens`;
  const load = async () =>
    setTokens((await dashboardApi<{ data: Token[] }>(path)).data);
  useEffect(() => {
    void action.run(load);
  }, [path]);
  return (
    <>
      <Header
        title="API tokens"
        description="Connect your applications with specific permissions for this environment."
      />
      <Notice error={action.error} />
      {secret && (
        <Secret
          title="Token credentials"
          value={secret}
          onDismiss={() => setSecret("")}
        />
      )}
      <PackageSetup />
      <section className="admin-section">
        <h2>Create token</h2>
        <form
          className="stack-form"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const result = await dashboardApi<{ id: string; secret: string }>(
                path,
                json("POST", { name, scopes }),
              );
              setSecret(
                `Token ID: ${result.id}\nToken secret: ${result.secret}`,
              );
              setName("");
              await load();
            });
          }}
        >
          <label>
            Token name
            <input
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My application server"
            />
          </label>
          <fieldset className="scope-options">
            <legend>Permissions</legend>
            {[
              ["video:read", "View videos"],
              ["video:write", "Create and edit videos"],
              ["system:read", "View keys and webhooks"],
              ["system:write", "Manage keys and webhooks"],
              ["data:read", "View analytics"],
              ["data:write", "Manage analytics keys"],
            ].map(([scope, label]) => (
              <label key={scope}>
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(e) =>
                    setScopes((values) =>
                      e.target.checked
                        ? [...values, scope]
                        : values.filter((v) => v !== scope),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </fieldset>
          <button className="primary" disabled={action.busy || !scopes.length}>
            Create token
          </button>
        </form>
      </section>
      <section className="admin-section">
        <h2>Environment tokens</h2>
        {tokens === null ? (
          <p role="status">Loading tokens…</p>
        ) : !tokens.length ? (
          <p className="empty-inline">
            There are no tokens for this environment yet.
          </p>
        ) : (
          <div className="management-list">
            {tokens.map((token) => (
              <div className="management-row" key={token.id}>
                <div>
                  <strong>{token.name}</strong>
                  <code>{token.id}</code>
                  <span>{token.scopes.join(" · ")}</span>
                  <small>
                    {token.revoked_at
                      ? "Revoked"
                      : `Created ${date(token.created_at)}`}
                  </small>
                </div>
                {!token.revoked_at && (
                  <Confirm
                    label="Revoke token"
                    question="Applications using it will lose access."
                    disabled={action.busy}
                    onConfirm={() =>
                      action.run(async () => {
                        await dashboardApi(
                          `${path}/${token.id}`,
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
  );
}
