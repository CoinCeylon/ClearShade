"use client";

import { Button, useToast, type ButtonProps } from "@clearshade/ui";

/** Copies a value to the clipboard and says so. `label` names the value: "Copy title ID". */
export function CopyButton({
  value,
  label,
  copied = "Copied",
  children = "Copy",
  ...props
}: { value: string; label: string; copied?: string } & Omit<ButtonProps, "onClick" | "aria-label">) {
  const toast = useToast();

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      toast(copied, "ok");
    } catch {
      // No clipboard on a plain http page, or permission refused.
      toast("Could not copy. Select the text and copy it by hand.", "refused");
    }
  }

  return (
    <Button variant="secondary" size="sm" aria-label={label} onClick={() => void copy()} {...props}>
      {children}
    </Button>
  );
}
