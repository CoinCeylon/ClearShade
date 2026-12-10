import { verifyDeploymentCli } from "../verify-deployment-cli.js";

process.exitCode = verifyDeploymentCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
