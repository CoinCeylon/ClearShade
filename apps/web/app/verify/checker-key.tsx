import { config } from "@/lib/config";

import { Fact, Hex, Note } from "./chain-parts";

/**
 * What lets anyone check the AI document check: the hash of the signed report, which a pledge
 * writes on-chain, and the checker's public key. The key is public configuration compiled into the
 * page; it is not asked from the platform when the page runs.
 */
export function CheckerKey({
  reportHash,
  publicKey = config.checkerPublicKey,
}: {
  /** From the pledge in the title's datum; null when the title is not pledged. */
  reportHash: string | null;
  publicKey?: string | null;
}) {
  if (!reportHash && !publicKey) return null;
  return (
    <Fact term="Document check">
      {reportHash ? (
        <>
          <span className="text-sm text-muted">Report hash</span>
          <Hex>{reportHash}</Hex>
          <Note>The hash of the signed AI check report, written on Cardano when the title was pledged.</Note>
        </>
      ) : null}
      {publicKey ? (
        <>
          <span className="text-sm text-muted">Checker&rsquo;s public key (Ed25519)</span>
          <Hex>{publicKey}</Hex>
          <Note>
            The checker signs every report with this key, so anyone holding a report can check its signature.
            The key is published by ClearShade; it is not read from the chain.
          </Note>
        </>
      ) : null}
    </Fact>
  );
}
