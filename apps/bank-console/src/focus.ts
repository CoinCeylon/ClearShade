import { useEffect, useRef } from "react";

/**
 * Moves focus to an element when `value` changes to something: the result of an action that
 * removed, or left behind, whatever had focus. Not on the first draw, so opening a page never
 * moves focus by itself.
 */
export function useFocusOn<T extends HTMLElement>(value: unknown) {
  const ref = useRef<T>(null);
  const last = useRef(value);
  useEffect(() => {
    if (value && value !== last.current) ref.current?.focus();
    last.current = value;
  }, [value]);
  return ref;
}
