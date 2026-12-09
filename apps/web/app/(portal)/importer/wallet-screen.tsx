"use client";

import { Badge, Button, Notice, PrivacyLabel, Skeleton, type PrivacyKind } from "@clearshade/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { explainError } from "@/lib/api/problem";
import { getLinkedWallet, requestTestTusd } from "@/lib/api/wallet";
import { formatAda, formatDateTime, formatTusd } from "@/lib/format";
import { useSession } from "@/lib/session";
import { useWalletBalance } from "@/lib/wallet/balance";
import { linkConnectedWallet } from "@/lib/wallet/link";
import { explainWalletError, PREPROD_FAUCET_URL } from "@/lib/wallet/messages";
import { useWallet } from "@/lib/wallet/provider";
import { WalletError, type Connection, type InstalledWallet } from "@/lib/wallet/types";

/*
 * The importer's wallet page (DESIGN §11.1, issue #47): find a wallet extension, connect it, show
 * who it is on Cardano and what it holds, and link it to the organisation.
 *
 * The importer trusts Cardano and its own wallet, not the platform (§3.2). So the keys stay in the
 * extension, and this page says so; the address, the key hash and the balances are public on
 * Cardano, and this page says that too.
 */

const linkClass = "rounded-sm font-medium text-ink underline underline-offset-4";
/** A button whose label is a whole phrase: on a narrow screen it wraps instead of widening the page. */
const wrappingButton = "h-auto min-h-10 py-2 text-left whitespace-normal";

/** Below this, a purchase's fee and collateral may not be covered. */
const LOW_ADA_LOVELACE = 5_000_000n;

export const LINKED_WALLET_KEY = ["wallet", "linked"] as const;

function Section({
  id,
  heading,
  privacy,
  children,
}: {
  id: string;
  heading: string;
  privacy?: PrivacyKind;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="panel grid grid-cols-[minmax(0,1fr)] content-start gap-4 p-6 sm:p-7"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={id} className="type-title mr-auto text-xl">
          {heading}
        </h2>
        {privacy ? <PrivacyLabel kind={privacy} /> : null}
      </div>
      {children}
    </section>
  );
}

function FaucetLink() {
  return (
    <a href={PREPROD_FAUCET_URL} target="_blank" rel="noreferrer noopener" className={linkClass}>
      Cardano Preprod faucet<span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function WalletScreen() {
  const { connection } = useWallet();

  return (
    <PortalPage>
      <PageMasthead title="Wallet">
        <p>
          Connect Lace or Eternl on Cardano Preprod to receive titles and pay for them. Your keys stay in the
          wallet: ClearShade never asks for a seed phrase or a private key.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {connection ? (
        <>
          <Connected connection={connection} />
          <Balance connection={connection} />
          <LinkWallet connection={connection} />
        </>
      ) : (
        <Choose />
      )}
    </PortalPage>
  );
}

/* Not connected: the wallets in this browser. */

function walletName(installed: InstalledWallet[] | undefined, walletId: string): string {
  return installed?.find((wallet) => wallet.id === walletId)?.name ?? walletId;
}

function Choose() {
  const { installed, remembered, state, connect, lookAgain } = useWallet();
  const connecting = state.status === "connecting" ? state.walletId : undefined;

  return (
    <Section id="wallet-choose" heading="Connect a wallet">
      {state.status === "error" ? (
        <ConnectProblem
          error={state.error}
          wallet={walletName(installed, state.walletId)}
          onRetry={() => void connect(state.walletId)}
          busy={false}
        />
      ) : null}

      {installed === undefined ? (
        <div role="status" className="grid gap-3">
          <span className="sr-only">Looking for wallets in this browser</span>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : installed.length === 0 ? (
        <div className="grid justify-items-start gap-3">
          <h3 className="font-semibold text-ink">Install Lace or Eternl</h3>
          <p className="max-w-[60ch] text-muted">
            No Cardano wallet was found in this browser. Install the{" "}
            <a href="https://www.lace.io/" target="_blank" rel="noreferrer noopener" className={linkClass}>
              Lace<span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            or{" "}
            <a href="https://eternl.io/" target="_blank" rel="noreferrer noopener" className={linkClass}>
              Eternl<span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            extension, set its network to Preprod, and get test ADA from the <FaucetLink />.
          </p>
          <Button variant="secondary" onClick={() => void lookAgain()}>
            Look again
          </Button>
        </div>
      ) : (
        <>
          <p className="max-w-[60ch] text-muted">
            Your wallet asks whether this site may read its addresses and balance. It asks again before every
            signature.
          </p>
          <ul className="grid gap-0">
            {[...installed]
              .sort((a, b) => Number(b.id === remembered) - Number(a.id === remembered))
              .map((wallet) => (
                <li
                  key={wallet.id}
                  className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line/70 py-3"
                >
                  {wallet.icon ? (
                    // The extension's own picture, carried in the address itself: nothing is fetched.
                    <img src={wallet.icon} alt="" width={28} height={28} className="size-7 shrink-0" />
                  ) : (
                    <span aria-hidden className="size-7 shrink-0 rounded-full border border-line bg-wash" />
                  )}
                  <p className="mr-auto min-w-0">
                    <span className="font-medium break-words text-ink">{wallet.name}</span>
                    {wallet.id === remembered ? (
                      <span className="block text-sm text-muted">Connected last time</span>
                    ) : null}
                  </p>
                  <Button
                    variant={wallet.id === remembered ? "primary" : "secondary"}
                    busy={connecting === wallet.id}
                    disabled={connecting !== undefined}
                    onClick={() => void connect(wallet.id)}
                  >
                    {wallet.id === remembered ? "Reconnect" : "Connect"}
                    <span className="sr-only"> {wallet.name}</span>
                  </Button>
                </li>
              ))}
          </ul>
          {connecting !== undefined ? (
            <p role="status" className="text-muted">
              Waiting for {walletName(installed, connecting)}. Approve the request in the wallet, then the
              network is checked.
            </p>
          ) : null}
        </>
      )}
    </Section>
  );
}

function ConnectProblem({
  error,
  wallet,
  onRetry,
  busy,
}: {
  error: WalletError;
  wallet: string;
  onRetry: () => void;
  busy: boolean;
}) {
  const problem = explainWalletError(error.code, wallet);
  return (
    <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
      <p>
        <strong className="font-semibold">{problem.title}.</strong> {problem.message}
      </p>
      {problem.faucet ? (
        <p>
          <FaucetLink />
        </p>
      ) : null}
      {problem.retry ? (
        <Button variant="secondary" size="sm" busy={busy} onClick={onRetry}>
          Try again<span className="sr-only">: {wallet}</span>
        </Button>
      ) : null}
    </Notice>
  );
}

/* Connected: who the wallet is on Cardano. */

function Connected({ connection }: { connection: Connection }) {
  const { installed, disconnect, addressChanged, dismissAddressChange } = useWallet();
  const name = walletName(installed, connection.walletId);

  return (
    <Section id="wallet-identity" heading="Your wallet" privacy="public-cardano">
      {addressChanged ? (
        <Notice role="status" className="grid justify-items-start gap-2">
          <p>
            <strong className="font-semibold">The wallet switched to another address.</strong> This page now
            shows the new address and key hash. Offers addressed to the old key are not offers to this one.
          </p>
          <Button variant="secondary" size="sm" onClick={dismissAddressChange}>
            Understood
          </Button>
        </Notice>
      ) : null}

      <dl className="grid">
        <Fact term="Wallet">
          <p className="font-medium break-words text-ink">{name}</p>
        </Fact>
        <Fact term="Network">
          <Badge tone="cardano">Cardano Preprod</Badge>
          <Note>
            Confirmed with Preprod itself: it knows a transaction this wallet holds funds from. A test
            network, so nothing here has real value.
          </Note>
        </Fact>
        <Fact term="Address">
          <Hex>{connection.changeAddress}</Hex>
          <CopyButton value={connection.changeAddress} label="Copy address" copied="Address copied" />
        </Fact>
        <Fact term="Payment key hash">
          <Hex>{connection.keyHash}</Hex>
          <CopyButton value={connection.keyHash} label="Copy payment key hash" copied="Key hash copied" />
          <Note>Give this key hash to a seller, so they can address an offer to you.</Note>
        </Fact>
      </dl>

      <div className="grid justify-items-start gap-2 border-t border-line/70 pt-4">
        <Button variant="secondary" onClick={disconnect}>
          Disconnect<span className="sr-only"> {name}</span>
        </Button>
        <Note>
          This page then forgets the wallet. {name} keeps this site in its list of connected sites until you
          remove it there.
        </Note>
      </div>
    </Section>
  );
}

/* Connected: what the wallet holds. */

function Balance({ connection }: { connection: Connection }) {
  const { installed } = useWallet();
  const session = useSession();
  const balance = useWalletBalance();
  const name = walletName(installed, connection.walletId);
  const lowAda = balance.data !== undefined && BigInt(balance.data.lovelace) < LOW_ADA_LOVELACE;

  return (
    <Section id="wallet-balance" heading="Balance" privacy="public-cardano">
      {balance.data ? (
        <>
          <dl className="grid">
            <Fact term="Test ADA">
              <p className="type-figures text-lg text-ink">{formatAda(balance.data.lovelace)}</p>
              <Note>Pays the fee and the collateral when you buy a title.</Note>
            </Fact>
            <Fact term="tUSD-D">
              {balance.data.tusd === null ? (
                <Note>
                  tUSD-D is not deployed on Preprod yet, so there is no token to count. The balance appears
                  here once it is.
                </Note>
              ) : (
                <>
                  <p className="type-figures text-lg text-ink">{formatTusd(balance.data.tusd)}</p>
                  <Note>The test stablecoin of this demonstration. It has no value.</Note>
                </>
              )}
            </Fact>
          </dl>
          {lowAda ? (
            <Notice className="grid justify-items-start gap-1">
              <p>
                <strong className="font-semibold">This wallet has little test ADA.</strong> Buying a title
                needs some for the fee and the collateral. Get it from the <FaucetLink />.
              </p>
            </Notice>
          ) : null}
        </>
      ) : balance.isError ? (
        <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
          <p>
            <strong className="font-semibold">The wallet did not give its balance.</strong> Open {name},
            unlock it, and try again.
          </p>
          <Button variant="secondary" size="sm" onClick={() => void balance.refetch()}>
            Try again<span className="sr-only">: balance</span>
          </Button>
        </Notice>
      ) : (
        <div role="status" className="grid gap-3">
          <span className="sr-only">Reading the balance from the wallet</span>
          <Skeleton className="h-6 w-2/5" />
          <Skeleton className="h-6 w-1/3" />
        </div>
      )}

      {session.data?.demoMode ? (
        <TestTusd key={connection.changeAddress} address={connection.changeAddress} />
      ) : null}
    </Section>
  );
}

/** Demo mode only: test tUSD-D from the importer's bank. */
function TestTusd({ address }: { address: string }) {
  // One key for this address (the component is made anew for another): a retry is the same request.
  const key = useRef<string>(undefined);
  const request = useMutation({
    mutationFn: () => requestTestTusd(address, (key.current ??= crypto.randomUUID())),
  });
  const failure = request.isError ? explainError(request.error) : undefined;

  return (
    <div className="grid justify-items-start gap-2 border-t border-line/70 pt-4">
      <Button
        variant="secondary"
        className={wrappingButton}
        busy={request.isPending}
        disabled={request.isPending || request.isSuccess}
        onClick={() => request.mutate()}
      >
        Request test tUSD-D from Bank C (Hamburg)
      </Button>
      <Note>
        Demo mode only. Your bank mints test tUSD-D to this wallet&rsquo;s address in a Cardano transaction.
      </Note>
      {request.isSuccess ? (
        <Notice tone="ok" role="status">
          <strong className="font-semibold">Requested.</strong> Bank C (Hamburg) has been asked to mint to
          this address. The balance above changes once its transaction is confirmed on Cardano.
        </Notice>
      ) : null}
      {failure ? (
        <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
          <p>
            <strong className="font-semibold">The request was not sent.</strong> {failure.message}
          </p>
          {failure.requestId ? (
            <p className="type-figures text-sm text-muted">Reference: {failure.requestId}</p>
          ) : null}
        </Notice>
      ) : null}
    </div>
  );
}

/* Connected: the link between this wallet and the organisation. */

function LinkWallet({ connection }: { connection: Connection }) {
  const { installed, refresh } = useWallet();
  const session = useSession();
  const queryClient = useQueryClient();
  const linked = useQuery({ queryKey: LINKED_WALLET_KEY, queryFn: ({ signal }) => getLinkedWallet(signal) });
  const organisation = session.data?.organisation;
  const name = walletName(installed, connection.walletId);

  /** The address the last attempt was made for: its outcome is shown for that address only. */
  const [triedFor, setTriedFor] = useState<string>();
  const link = useMutation({
    mutationFn: () => linkConnectedWallet(connection, organisation!.id),
    onSuccess: (wallet) => queryClient.setQueryData(LINKED_WALLET_KEY, wallet),
    onError: (error) => {
      // The page must show the address the wallet answers with now, before the user tries again.
      if (error instanceof WalletError && error.code === "address-changed") void refresh();
    },
  });

  const changed = link.error instanceof WalletError && link.error.code === "address-changed";
  const failure =
    !link.isError || !(changed || triedFor === connection.changeAddress)
      ? undefined
      : link.error instanceof WalletError
        ? { ...explainWalletError(link.error.code, name), requestId: undefined }
        : { title: "The wallet was not linked", ...explainError(link.error) };

  const here = linked.data?.keyHash === connection.keyHash;

  return (
    <Section id="wallet-link" heading="Link to your organisation" privacy="off-chain">
      {linked.isPending ? (
        <div role="status" className="grid gap-3">
          <span className="sr-only">Loading the linked wallet</span>
          <Skeleton className="h-5 w-4/5" />
          <Skeleton className="h-5 w-3/5" />
        </div>
      ) : linked.isError ? (
        <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
          <p>
            <strong className="font-semibold">The linked wallet could not be loaded.</strong>{" "}
            {explainError(linked.error).message}
          </p>
          <Button variant="secondary" size="sm" onClick={() => void linked.refetch()}>
            Try again<span className="sr-only">: linked wallet</span>
          </Button>
        </Notice>
      ) : (
        <>
          {here && linked.data ? (
            <Notice tone="ok" role="status">
              <strong className="font-semibold">
                This wallet is linked to {organisation?.name ?? "your organisation"}.
              </strong>{" "}
              Linked on {formatDateTime(linked.data.linkedAt)}. Sellers on ClearShade can offer titles to your
              organisation by name.
            </Notice>
          ) : (
            <>
              {linked.data ? (
                <Notice className="grid gap-1">
                  <p>
                    <strong className="font-semibold">
                      {organisation?.name ?? "Your organisation"} is linked to another wallet key.
                    </strong>{" "}
                    Linking this wallet replaces it. Offers already addressed to the other key stay with that
                    key.
                  </p>
                  <p>
                    <Hex>{linked.data.keyHash}</Hex>
                  </p>
                </Notice>
              ) : null}
              <p className="max-w-[60ch] text-muted">
                Linking shows ClearShade that {organisation?.name ?? "your organisation"} controls this
                wallet&rsquo;s key, so sellers can offer titles to you by name. {name} asks you to sign one
                line of text. It is not a transaction, moves nothing and costs nothing.
              </p>
              <Button
                className={wrappingButton}
                busy={link.isPending}
                disabled={link.isPending || !organisation}
                onClick={() => {
                  setTriedFor(connection.changeAddress);
                  link.mutate();
                }}
              >
                Link this wallet to my organisation
              </Button>
              {link.isPending ? (
                <p role="status" className="text-muted">
                  Waiting for the signature in {name}.
                </p>
              ) : null}
            </>
          )}
          {failure ? (
            <Notice tone="refused" role="alert" className="grid justify-items-start gap-1">
              <p>
                <strong className="font-semibold">{failure.title}.</strong> {failure.message}
              </p>
              {failure.requestId ? (
                <p className="type-figures text-sm text-muted">Reference: {failure.requestId}</p>
              ) : null}
            </Notice>
          ) : null}
        </>
      )}
    </Section>
  );
}
