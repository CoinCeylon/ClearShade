import { useCallback, useRef } from "react";

/**
 * One idempotency key per officer action. Sending the same input again (a retry after a failure,
 * or a second click) reuses the key, so the node does the action once. Different input is a
 * different action and gets a new key.
 */
export function useIdempotencyKey(): (input: unknown) => string {
  const last = useRef<{ input: string; key: string } | null>(null);
  return useCallback((input: unknown) => {
    const text = JSON.stringify(input);
    if (last.current?.input !== text) last.current = { input: text, key: crypto.randomUUID() };
    return last.current.key;
  }, []);
}
