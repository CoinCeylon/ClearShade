import { interval, map } from "rxjs";
import { expect, it, vi } from "vitest";

import { syncWallet, type Wallet } from "../src/lib/midnight-wallet.js";

it("checkpoints a wallet that is still making progress when the sync deadline expires", async () => {
  vi.useFakeTimers();
  try {
    const save = vi.fn().mockResolvedValue(undefined);
    const state = interval(5_000).pipe(
      map((index) => ({
        shielded: { progress: { isStrictlyComplete: () => true } },
        unshielded: { progress: { isStrictlyComplete: () => true } },
        dust: { progress: { appliedIndex: BigInt(index), isStrictlyComplete: () => false } },
      })),
    );
    const wallet = { facade: { state: () => state }, log: vi.fn(), save } as unknown as Wallet;

    const result = expect(syncWallet(wallet, 30 * 60_000)).rejects.toThrow(
      "wallet sync did not finish within 30 min",
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 15_000);

    await result;
    expect(save).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
