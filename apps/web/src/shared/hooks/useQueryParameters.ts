import { useCallback, useRef } from "react";
import { useSearchParams } from "react-router";

/** Patch related parameters atomically without discarding other feature state. */
export function useQueryParameters() {
  const [parameters, setParameters] = useSearchParams();
  const current = useRef(parameters);
  current.current = parameters;
  const patch = useCallback(
    (
      changes: Record<string, string | null>,
      options: { replace?: boolean } = {},
    ) => {
      const next = new URLSearchParams(current.current);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) next.delete(key);
        else next.set(key, value);
      }
      if (next.toString() === current.current.toString()) return;
      current.current = next;
      setParameters(next, { preventScrollReset: true, ...options });
    },
    [setParameters],
  );
  return [parameters, patch] as const;
}
