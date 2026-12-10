import {
  Button,
  buttonClass,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  Notice,
} from "@clearshade/ui";
import { useRef, useState, type FormEvent, type ReactNode } from "react";

/**
 * A dialog that holds the form of one officer action. It names what will happen, stays open
 * while the node answers and when the node refuses, and closes once the node agreed.
 *
 * After it closes on success, focus is left for the page to place on the result: the button
 * that opened the dialog has usually gone by then.
 */
export function FormDialog({
  trigger,
  title,
  description,
  submitLabel,
  pendingLabel,
  pending,
  failure,
  onSubmit,
  onClosed,
  children,
}: {
  /** The button that opens the dialog. */
  trigger: ReactNode;
  title: string;
  description: string;
  submitLabel: string;
  pendingLabel: string;
  pending: boolean;
  /** What to say when the node refused, or null. */
  failure: string | null;
  /** Checks the form and sends it. Call `close` once the node has agreed. */
  onSubmit: (close: () => void) => void;
  /** Called when the dialog closes, for any reason. */
  onClosed: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  /** True once the node agreed: focus then goes to the result, not back to the button. */
  const done = useRef(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) done.current = false;
        else onClosed();
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        title={title}
        description={description}
        onCloseAutoFocus={(event) => {
          if (done.current) event.preventDefault();
        }}
      >
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            onSubmit(() => {
              done.current = true;
              setOpen(false);
              onClosed();
            });
          }}
        >
          {children}
          {failure ? (
            <Notice tone="refused" role="alert">
              {failure}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-3">
            <DialogClose className={buttonClass("secondary")}>Go back</DialogClose>
            <Button type="submit" busy={pending}>
              {pending ? pendingLabel : submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
