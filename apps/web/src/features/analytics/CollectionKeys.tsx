import type { FormEvent } from "react";
import type { DataCollectionKey } from "../../../../../packages/sdk/src/data";
import type { CollectionKeyActions } from "./useCollectionKeys";

export function CollectionKeys({
  keys,
  canWrite,
  actions,
}: {
  keys: DataCollectionKey[];
  canWrite: boolean;
  actions: CollectionKeyActions;
}) {
  const { name, setName, busy, confirm, setConfirm, create, revoke, copyKey } =
    actions;
  return (
    <section
      id="analytics-configuration"
      className="admin-section"
      aria-labelledby="analytics-keys-title"
    >
      <h2 id="analytics-keys-title">Public collection keys</h2>
      <p>
        These keys allow sending view events. To query statistics from an
        application, create a token with analytics permissions in API tokens.
      </p>
      {keys.length === 0 ? (
        <p>There are no collection keys yet.</p>
      ) : (
        <ul className="analytics-key-list">
          {keys.map((key) => (
            <li key={key.id}>
              <div className="analytics-key-heading">
                <strong>{key.name}</strong>
                <span>{key.revoked_at ? "Revoked" : "Enabled"}</span>
              </div>
              <label>
                Public key for {key.name}
                <input
                  readOnly
                  value={key.collection_key}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </label>
              <p className="analytics-help">
                Destination: {key.collection_domain}
              </p>
              {!key.revoked_at && (
                <div className="analytics-key-actions">
                  <button
                    className="text-button"
                    onClick={() => void copyKey(key.collection_key)}
                  >
                    Copy public key
                  </button>
                  {canWrite &&
                    (confirm === key.id ? (
                      <>
                        <span>
                          Revoke this key? It will stop accepting events.
                        </span>
                        <button
                          className="delete-button"
                          disabled={busy}
                          onClick={() => void revoke(key.id)}
                        >
                          Confirm revocation
                        </button>
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => setConfirm(null)}
                        >
                          Keep key
                        </button>
                      </>
                    ) : (
                      <button
                        className="delete-button"
                        onClick={() => setConfirm(key.id)}
                      >
                        Revoke {key.name}
                      </button>
                    ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {canWrite && (
        <form
          className="analytics-key-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void create(name.trim());
          }}
        >
          <label>
            Key name
            <input
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Application or website"
            />
          </label>
          <button
            className="secondary"
            disabled={
              busy ||
              !name.trim() ||
              keys.filter((k) => !k.revoked_at).length >= 10
            }
          >
            Create public key
          </button>
        </form>
      )}
    </section>
  );
}
export function AnalyticsActivation({
  total,
  canWrite,
  actions,
}: {
  total: number | null | undefined;
  canWrite: boolean;
  actions: CollectionKeyActions;
}) {
  const { busy, create } = actions;
  return (
    <section className="admin-section analytics-activation">
      <h2>{total ? "Collection is disabled" : "Enable playback analytics"}</h2>
      <p>
        {total
          ? "You can view retained history. Enable a key to receive views again."
          : "Collect views, errors, startup times, and buffering from this environment's links and embeds."}
      </p>
      {canWrite ? (
        <button
          className="primary"
          disabled={busy}
          onClick={() => void create("Website")}
        >
          {busy ? "Enabling…" : "Enable analytics"}
        </button>
      ) : (
        <p>A member with write access can enable it for this environment.</p>
      )}
    </section>
  );
}
