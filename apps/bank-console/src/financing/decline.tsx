import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  Field,
  Notice,
  Textarea,
  buttonClass,
} from "@clearshade/ui";
import { useId, useState, type FormEvent } from "react";

import { useDecline, type FinancingRequest } from "../api/financing";
import { explainError } from "../api/problem";
import { useIdempotencyKey } from "./idempotency";

/** Declines a request, with the reason the bank wants on file. The reason stays in the bank node. */
export function DeclineButton({ request }: { request: FinancingRequest }) {
  const id = useId();
  const decline = useDecline(request.id);
  const keyFor = useIdempotencyKey();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string>();

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = reason.trim();
    if (!text) return setError("Enter the reason for declining");
    if (text.length > 500) return setError("Use 500 characters or fewer");
    setError(undefined);
    decline.mutate({ reason: text, idempotencyKey: keyFor(text) }, { onSuccess: () => setOpen(false) });
  }

  const failure = decline.isError ? explainError(decline.error) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) decline.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary">Decline this request</Button>
      </DialogTrigger>
      <DialogContent
        title="Decline this request"
        description={`${request.exporter} will see that your bank declined. The reason stays in your bank node.`}
      >
        <form noValidate onSubmit={submit} className="grid gap-4">
          <Field id={`${id}-reason`} label="Reason" error={error}>
            <Textarea
              id={`${id}-reason`}
              value={reason}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-reason-error` : undefined}
              onChange={(event) => {
                setReason(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
          {failure ? (
            <Notice tone="refused" role="alert">
              The request was not declined. {failure.message}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-3">
            <DialogClose className={buttonClass("secondary")}>Go back</DialogClose>
            <Button type="submit" busy={decline.isPending} disabled={decline.isPending}>
              {decline.isPending ? "Declining" : "Decline"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
