/*
 * Time in the financing_registry contract (DESIGN §6.5, §17).
 *
 * Block time, as `blockTimeLt` and `blockTimeGte` compare it, is whole SECONDS since the Unix
 * epoch: the runtime's block context field is `secondsSinceEpoch`, and it defaults to
 * `Math.floor(Date.now() / 1000)`. The first simulator test (`block_time_unit_is_confirmed`)
 * holds this in place. The Midnight indexer reports a block's `timestamp` in milliseconds, so
 * a time read from it goes through `toBlockTime` before it reaches a circuit.
 */

export const BLOCK_TIME_UNIT = "seconds";

/**
 * How far `registered_at` may lie behind the block time. The contract has the same number as
 * a literal (`reg + 3600`); the tests fail if the two drift apart.
 */
export const ONE_HOUR = 3_600n;

/** The longest a claim may live after `registered_at`: 365 days. The constructor's argument. */
export const MAX_CLAIM_LIFE = 365n * 24n * ONE_HOUR;

/** The member tree is a `MerkleTree<10, Bytes<32>>`: 2^10 leaves. */
export const MEMBER_TREE_DEPTH = 10;
export const MAX_MEMBERS = 2 ** MEMBER_TREE_DEPTH;

/** Milliseconds since the epoch (`Date.now()`, an indexer block `timestamp`) as block time. */
export function toBlockTime(epochMilliseconds: number): bigint {
  if (!Number.isFinite(epochMilliseconds) || epochMilliseconds < 0)
    throw new Error("a time must be a non-negative number of milliseconds since the Unix epoch");
  return BigInt(Math.floor(epochMilliseconds / 1000));
}
