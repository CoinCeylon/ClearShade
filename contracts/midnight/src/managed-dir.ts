import { fileURLToPath } from "node:url";

/**
 * The committed compiled output: the contract module, the circuit files, the verifier keys and
 * the manifest. A proof server also needs the prover keys, which `pnpm compact` writes here.
 * The path is the same from `src/` and from `dist/`: both sit one level under the package.
 */
export const MANAGED_DIR = fileURLToPath(new URL("../managed/financing_registry", import.meta.url));
