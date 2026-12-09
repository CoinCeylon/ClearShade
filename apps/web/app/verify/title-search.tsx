"use client";

import { Button, Field, Input } from "@clearshade/ui";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { normaliseTitleId } from "@/lib/chain/title-id";

export const INVALID_TITLE_ID = "A title ID is 64 hexadecimal characters";

/**
 * The search box. It only checks the form of what was typed and goes to the title's own address;
 * nothing is sent anywhere for an ID that is not well formed. It never asks for a bill number.
 */
export function TitleSearch({ initial = "", invalid = false }: { initial?: string; invalid?: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | undefined>(invalid ? INVALID_TITLE_ID : undefined);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const titleId = normaliseTitleId(value);
    if (!titleId) {
      setError(INVALID_TITLE_ID);
      return;
    }
    setError(undefined);
    router.push(`/verify/${titleId}`);
  }

  return (
    <form onSubmit={submit} noValidate className="grid w-full gap-3">
      <Field
        id="title-id"
        label="Title ID"
        error={error}
        hint="64 hexadecimal characters, shown on the title's page in ClearShade. It is not the bill number."
      >
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="title-id"
            name="titleId"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(undefined);
            }}
            placeholder="71a0…"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "title-id-error" : "title-id-hint"}
            className="type-figures min-w-0 flex-1"
          />
          <Button type="submit" size="lg" className="h-11 shrink-0">
            Verify
          </Button>
        </div>
      </Field>
    </form>
  );
}
