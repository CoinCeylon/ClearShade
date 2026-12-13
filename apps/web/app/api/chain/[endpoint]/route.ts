import { createRelay, upstreamBase } from "@/lib/chain/relay";

/*
 * /api/chain/tip and /api/chain/asset_txs (GET), /api/chain/asset_utxos and /api/chain/tx_info
 * (POST): the read-only relay to Koios that the public verify page reads through. The rules it
 * keeps are in lib/chain/relay.ts.
 *
 * Only GET and POST are exported, so every other method is refused by the framework.
 */

export const dynamic = "force-dynamic";

const koiosToken = process.env.KOIOS_API_TOKEN?.trim();
const relay = createRelay({
  upstream: upstreamBase(process.env),
  ...(koiosToken ? { koiosToken } : {}),
});

type Context = { params: Promise<{ endpoint: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return relay.handle(request, (await context.params).endpoint);
}

export async function POST(request: Request, context: Context): Promise<Response> {
  return relay.handle(request, (await context.params).endpoint);
}
