import { run } from "./lib/env.js";
import { memberCommand } from "./lib/midnight-member.js";

/*
 * pnpm midnight:member gen --party <party> (#12). A secret is never printed.
 *
 *   gen --party bank-a        write that bank's member secret to .keys/bank-a/member-secret.hex
 *   gen --party consortium    write the admin secret to .keys/consortium/admin-secret.hex
 *
 * An existing file is never overwritten: a new member secret would be a different member leaf,
 * and a new admin secret could not administer a contract deployed with the old one.
 */

run(() => {
  memberCommand(process.argv.slice(2), { log: (line) => console.log(line) });
  return Promise.resolve();
});
