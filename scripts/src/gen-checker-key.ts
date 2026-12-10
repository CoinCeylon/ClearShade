/*
 * pnpm checker:key
 *
 * Creates the AI checker's Ed25519 signing key (#42) in .keys/checker/ (file mode 600, git-ignored)
 * and prints its public key with what to do next. If the key already exists it is kept as it is, and
 * its public key is printed again. The secret seed is never printed: the developer copies it from the
 * file into .env themselves.
 */
import { cliOptions, run } from "./lib/env.js";
import {
  checkerKeyInstructions,
  hasCheckerSeed,
  readCheckerPublicKey,
  writeNewCheckerSeed,
} from "./lib/checker-key.js";

run(() => {
  cliOptions({});
  const kept = hasCheckerSeed();
  const publicKey = kept ? readCheckerPublicKey() : writeNewCheckerSeed().publicKey;
  console.log(kept ? "The checker key already exists and was kept.\n" : "Created a new checker key.\n");
  console.log(checkerKeyInstructions(publicKey).join("\n"));
  return Promise.resolve();
});
