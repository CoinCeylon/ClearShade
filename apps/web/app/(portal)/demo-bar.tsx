"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  Select,
  useToast,
} from "@clearshade/ui";
import { useId, useState } from "react";

import { ApiError, explainError } from "@/lib/api/problem";
import { config } from "@/lib/config";
import { PORTALS } from "@/lib/nav";
import { useDemoSignIn, useDemoUsers, useResetDemo, type Session } from "@/lib/session";

/**
 * Shown only when the API says it runs in demo mode. It lets a judge move between the four roles
 * and put the demo data back to its starting state.
 */
export function DemoBar({ session }: { session: Session }) {
  const id = useId();
  const toast = useToast();
  const demoUsers = useDemoUsers();
  const demoSignIn = useDemoSignIn();
  const reset = useResetDemo();
  const [resetOffered, setResetOffered] = useState(true);

  return (
    <aside aria-label="Organisations" className="border-b border-line bg-wash text-sm print:hidden">
      <div className="mx-auto flex w-full max-w-[90rem] flex-wrap items-center gap-x-5 gap-y-2 px-4 py-2 sm:px-8">
        <p className="mr-auto">
          <strong className="font-semibold text-ink">Organisations.</strong> Switch role without signing in
          again.
          {config.standIn ? " Sign-in is local until the platform API is connected." : ""}
        </p>

        {demoUsers.data?.length ? (
          <div className="flex max-w-full min-w-0 items-center gap-2">
            <label htmlFor={`${id}-role`} className="shrink-0 whitespace-nowrap text-muted">
              View as
            </label>
            <Select
              id={`${id}-role`}
              className="h-8 w-auto max-w-full min-w-0 rounded-full text-sm"
              value={session.user.id}
              disabled={demoSignIn.isPending}
              onChange={(event) => {
                // The shell moves to the new role's home once the session changes.
                demoSignIn.mutate(event.target.value, {
                  onError: (error) => toast(explainError(error).message, "refused"),
                });
              }}
            >
              {demoUsers.data.map((user) => (
                <option key={user.id} value={user.id}>
                  {PORTALS[user.role].title}: {user.organisation}
                </option>
              ))}
            </Select>
          </div>
        ) : null}

        {resetOffered ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="secondary" size="sm" busy={reset.isPending}>
                Reset demo
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent
              title="Reset the demo data?"
              description="Every title, check, financing request and sale in the demo database goes back to its starting state. Transactions already on the test networks stay there."
            >
              <AlertDialogCancel asChild>
                <Button variant="ghost">Keep the data</Button>
              </AlertDialogCancel>
              <AlertDialogAction asChild>
                <Button
                  variant="danger"
                  onClick={() => {
                    reset.mutate(undefined, {
                      onSuccess: () => toast("Demo data reset.", "ok"),
                      onError: (error) => {
                        // A server without the reset action answers 404: stop offering it.
                        if (error instanceof ApiError && error.status === 404) {
                          setResetOffered(false);
                          toast("This server cannot reset demo data.", "refused");
                        } else {
                          toast(explainError(error).message, "refused");
                        }
                      },
                    });
                  }}
                >
                  Reset demo data
                </Button>
              </AlertDialogAction>
            </AlertDialogContent>
          </AlertDialog>
        ) : null}
      </div>
    </aside>
  );
}
