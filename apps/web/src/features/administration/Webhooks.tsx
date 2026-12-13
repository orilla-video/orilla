import { useEffect, useState } from "react";
import { dashboardApi, json } from "../../shared/api/dashboard-client";
import { Header, Notice, Secret, Confirm } from "./Controls";
import { useAction } from "./useAction";

export function Webhooks({
  environmentId,
  admin,
}: {
  environmentId: string;
  admin: boolean;
}) {
  type Hook = { id: string; address: string; enabled: boolean };
  type Delivery = {
    id: string;
    event_id: string;
    type: string;
    address: string;
    attempts: number;
    delivered_at: string | null;
    last_status: number | null;
    last_error: string | null;
  };
  const [hooks, setHooks] = useState<Hook[]>([]),
    [deliveries, setDeliveries] = useState<Delivery[]>([]),
    [address, setAddress] = useState(""),
    [secret, setSecret] = useState(""),
    [page, setPage] = useState(1),
    [hasMore, setHasMore] = useState(false),
    [detail, setDetail] = useState<unknown>(null);
  const action = useAction();
  const base = `/environments/${environmentId}`;
  const load = async () => {
    const h = await dashboardApi<{ data: Hook[] }>(`${base}/webhooks`);
    setHooks(h.data);
    const d = await dashboardApi<{ data: Delivery[]; hasMore: boolean }>(
      `${base}/deliveries?page=${page}`,
    );
    setDeliveries(d.data);
    setHasMore(d.hasMore);
  };
  useEffect(() => {
    void action.run(load);
  }, [base, page]);
  return (
    <>
      <Header
        title="Webhooks"
        description="Receive video updates and review each delivery."
      />
      <Notice error={action.error} />
      {secret && (
        <Secret
          title="Webhook signing secret"
          value={secret}
          onDismiss={() => setSecret("")}
        />
      )}
      <section className="admin-section">
        <h2>Destinations</h2>
        {hooks.length ? (
          <div className="management-list">
            {hooks.map((hook) => (
              <div className="management-row" key={hook.id}>
                <div>
                  <strong className="wrap-value">{hook.address}</strong>
                  <span>{hook.enabled ? "Active" : "Paused"}</span>
                </div>
                {admin && (
                  <div className="row-actions">
                    <button
                      className="secondary"
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await dashboardApi(
                            `${base}/webhooks/${hook.id}`,
                            json("PATCH", { enabled: !hook.enabled }),
                          );
                          await load();
                        })
                      }
                    >
                      {hook.enabled ? "Pause" : "Enable"}
                    </button>
                    <Confirm
                      label="Delete destination"
                      question="Its delivery history will also be deleted."
                      disabled={action.busy}
                      onConfirm={() =>
                        action.run(async () => {
                          await dashboardApi(
                            `${base}/webhooks/${hook.id}`,
                            json("DELETE"),
                          );
                          await load();
                        })
                      }
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="empty-inline">
            Add a destination to receive events such as video.asset.ready.
          </p>
        )}
        {admin && (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                const h = await dashboardApi<{
                  data: { signing_secret: string };
                }>(`${base}/webhooks`, json("POST", { address }));
                setSecret(h.data.signing_secret);
                setAddress("");
                await load();
              });
            }}
          >
            <label>
              Destination URL
              <input
                type="url"
                required
                maxLength={2048}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="https://your-application.com/webhooks"
              />
            </label>
            <button className="primary" disabled={action.busy}>
              Create webhook
            </button>
          </form>
        )}
      </section>
      <section className="admin-section">
        <div className="section-heading">
          <h2>Recent deliveries</h2>
          <button
            className="secondary"
            onClick={() => void action.run(load)}
            disabled={action.busy}
          >
            Refresh deliveries
          </button>
        </div>
        {!deliveries.length ? (
          <p className="empty-inline">
            Deliveries will appear when your videos generate events.
          </p>
        ) : (
          <div className="management-list">
            {deliveries.map((delivery) => (
              <div className="management-row" key={delivery.id}>
                <div>
                  <strong>{delivery.type}</strong>
                  <span>
                    {delivery.delivered_at
                      ? "Delivered"
                      : delivery.attempts >= 12
                        ? "Undelivered"
                        : delivery.attempts
                          ? "Retrying"
                          : "Pending"}{" "}
                    · {delivery.attempts} attempts
                    {delivery.last_status
                      ? ` · HTTP ${delivery.last_status}`
                      : ""}
                  </span>
                  <small className="wrap-value">{delivery.address}</small>
                </div>
                <div className="row-actions">
                  <button
                    className="secondary"
                    onClick={() =>
                      void action.run(async () =>
                        setDetail(
                          await dashboardApi(
                            `${base}/deliveries/${delivery.id}`,
                          ),
                        ),
                      )
                    }
                  >
                    View delivery
                  </button>
                  {admin && (
                    <button
                      className="text-button"
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await dashboardApi(
                            `${base}/deliveries/${delivery.id}/replay`,
                            json("POST"),
                          );
                          await load();
                        })
                      }
                    >
                      Resend
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="form-actions pagination">
          <button
            className="secondary"
            disabled={page === 1 || action.busy}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </button>
          <span>Page {page}</span>
          <button
            className="secondary"
            disabled={!hasMore || action.busy}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </div>
        {detail !== null && (
          <section className="delivery-detail">
            <div className="section-heading">
              <h3>Event and history</h3>
              <button className="text-button" onClick={() => setDetail(null)}>
                Close delivery
              </button>
            </div>
            <pre>{JSON.stringify(detail, null, 2)}</pre>
          </section>
        )}
      </section>
    </>
  );
}
