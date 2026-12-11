/*
 * Run the sample webhook receiver: `pnpm sim:webhook`.
 * Set WEBHOOK_SECRET to the whsec_ value the API showed once, and WEBHOOK_PORT if 4400 is taken.
 */
import { secretBytes, startWebhookReceiver } from "./carrier/src/webhook-receiver.js";

const shown = process.env.WEBHOOK_SECRET;
if (shown === undefined || shown === "") {
  process.stderr.write("WEBHOOK_SECRET is not set. Use the whsec_ value the API showed once.\n");
  process.exit(1);
}

const port = Number(process.env.WEBHOOK_PORT ?? "4400");
const receiver = await startWebhookReceiver({ secret: secretBytes(shown), port });
process.stdout.write(`webhook receiver on http://127.0.0.1:${receiver.port}\n`);
