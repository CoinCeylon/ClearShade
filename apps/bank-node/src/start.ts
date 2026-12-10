/*
 * What a bank node checks before it builds anything (#30): the configuration, the secret files
 * and the deployment records. All three are read from disk and the environment only; nothing is
 * contacted. A failure here stops the node before it listens, with a message that names the
 * variables or the files at fault and never a value.
 */
import { ConfigError, loadConfig, type Config } from "./config.js";
import { checkCardanoDeployment, DeploymentError, readMidnightDeployment } from "./midnight/deployment.js";
import { createScrubber, type Scrubber } from "./scrubber.js";
import { loadSecrets, SecretsError, type Secrets, type SecretsOptions } from "./secrets.js";

export type Prepared = {
  config: Config;
  /** Knows every secret loaded here, the session secret included. */
  scrubber: Scrubber;
  secrets: Secrets;
  /** The financing registry's address on Midnight. */
  contractAddress: string;
};

/** Throws ConfigError, SecretsError or DeploymentError. */
export function prepare(
  env: Record<string, string | undefined> = process.env,
  options: SecretsOptions = {},
): Prepared {
  const config = loadConfig(env);
  const scrubber = createScrubber();
  const secrets = loadSecrets(config, scrubber, options);
  scrubber.addBytes(config.sessionSecret);
  checkCardanoDeployment(config.CARDANO_DEPLOYMENT);
  const contractAddress = readMidnightDeployment(config.MIDNIGHT_DEPLOYMENT, config.MIDNIGHT_NETWORK_ID);
  return { config, scrubber, secrets, contractAddress };
}

/**
 * What is printed when the node does not start. The three errors of `prepare` carry variable
 * names, file paths and fixed text only. Anything else is reduced to its class name: an unknown
 * error's message is not known to be free of secrets.
 */
export function startFailureMessage(error: unknown): string {
  if (error instanceof ConfigError || error instanceof SecretsError || error instanceof DeploymentError)
    return error.message;
  return `The bank node did not start: ${error instanceof Error ? error.name : "unknown error"}`;
}
