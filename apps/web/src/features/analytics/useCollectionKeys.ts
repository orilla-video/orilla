import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/asset-client";
import { json } from "../../shared/api/dashboard-client";

export function useCollectionKeys(apiKey: string, refresh: () => void) {
  const [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false),
    [name, setName] = useState(""),
    [confirm, setConfirm] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function create(keyName: string) {
    setBusy(true);
    setActionError("");
    try {
      await api(
        apiKey,
        "/v1/data/collection-keys",
        json("POST", { name: keyName }),
      );
      if (alive.current) {
        setName("");
        refresh();
      }
    } catch (e) {
      if (alive.current) {
        setActionError((e as Error).message);
        refresh();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function revoke(id: string) {
    setBusy(true);
    setActionError("");
    try {
      await api(
        apiKey,
        "/v1/data/collection-keys/" + encodeURIComponent(id),
        json("DELETE"),
      );
      if (alive.current) {
        setConfirm(null);
        refresh();
      }
    } catch (e) {
      if (alive.current) setActionError((e as Error).message);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function copyKey(value: string) {
    setActionError("");
    try {
      if (!navigator.clipboard?.writeText)
        throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(value);
    } catch {
      if (alive.current)
        setActionError("Could not copy. Select and copy the public key.");
    }
  }

  return {
    actionError,
    clearError: () => setActionError(""),
    busy,
    name,
    setName,
    confirm,
    setConfirm,
    create,
    revoke,
    copyKey,
  };
}
export type CollectionKeyActions = ReturnType<typeof useCollectionKeys>;
