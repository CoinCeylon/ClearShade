// Prints the consortium registry as it is on Cardano now, in the shape `pnpm registry:update --datum` takes:
//
//   node scripts/registry-show.mjs                  print it
//   node scripts/registry-show.mjs registry-v6.json  also write it to a file, to edit and submit
//
// Reads the network named in deployments/preprod.json through Koios (KOIOS_URL, or the public Preprod
// endpoint). Everything it prints is public on the chain: key hashes, carrier codes and numbers.
// It sends no transaction and reads no key.
import { readFileSync, writeFileSync } from "node:fs";

const { registry } = JSON.parse(
  readFileSync(new URL("../deployments/preprod.json", import.meta.url), "utf8"),
);
const koios = (process.env.KOIOS_URL ?? "https://preprod.koios.rest/api/v1").replace(/\/$/, "");
const headers = { "content-type": "application/json", accept: "application/json" };
if (process.env.KOIOS_API_TOKEN) headers.authorization = `Bearer ${process.env.KOIOS_API_TOKEN}`;

const response = await fetch(`${koios}/asset_utxos?select=inline_datum`, {
  method: "POST",
  headers,
  body: JSON.stringify({ _asset_list: [[registry.policyId, registry.assetName]], _extended: true }),
});
if (!response.ok) throw new Error(`Koios answered HTTP ${response.status}`);
const utxos = await response.json();
if (utxos.length !== 1) throw new Error(`expected one registry UTxO, found ${utxos.length}`);
const fields = utxos[0].inline_datum?.value?.fields;
if (!Array.isArray(fields) || fields.length !== 5)
  throw new Error("the registry datum is not in the expected shape");

const [version, carriers, banks, admins, threshold] = fields;
const ascii = (hex) => Buffer.from(hex, "hex").toString("latin1");
const datum = {
  version: Number(version.int),
  carriers: carriers.map.map((entry) => ({ keyHash: entry.k.bytes, code: ascii(entry.v.bytes) })),
  banks: banks.list.map((item) => item.bytes),
  admins: admins.list.map((item) => item.bytes),
  threshold: Number(threshold.int),
};

const text = `${JSON.stringify(datum, null, 2)}\n`;
process.stdout.write(text);
const out = process.argv[2];
if (out) {
  writeFileSync(out, text);
  console.error(
    `Written to ${out}. Change what you need, add 1 to "version", then run pnpm registry:update.`,
  );
}
