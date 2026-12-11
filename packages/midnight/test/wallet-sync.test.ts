import { interval, map, of } from "rxjs";
import { expect, it, vi } from "vitest";

import { syncWallet, walletStatus, type Wallet } from "../src/wallet.js";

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

const part = (complete: boolean) => ({ progress: { isStrictlyComplete: () => complete } });

it("reports a wallet as synced only when all three parts have caught up", async () => {
  const facade = (dustComplete: boolean) =>
    ({
      state: () =>
        of({
          shielded: part(true),
          unshielded: part(true),
          dust: { ...part(dustComplete), availableCoins: [{}], balance: () => 7n },
        }),
    }) as unknown as Wallet["facade"];

  await expect(walletStatus({ facade: facade(true) }, new Date(0))).resolves.toEqual({
    synced: true,
    dust: 7n,
  });
  await expect(walletStatus({ facade: facade(false) }, new Date(0))).resolves.toEqual({
    synced: false,
    dust: 7n,
  });
});

it("values DUST at the time it is given, and reads none when the wallet holds no DUST coin", async () => {
  const seen: Date[] = [];
  const facade = (coins: unknown[]) =>
    ({
      state: () =>
        of({
          shielded: part(true),
          unshielded: part(true),
          dust: {
            ...part(true),
            availableCoins: coins,
            balance: (at: Date) => {
              seen.push(at);
              return 9n;
            },
          },
        }),
    }) as unknown as Wallet["facade"];

  const at = new Date(1_800_000_000_000);
  await expect(walletStatus({ facade: facade([{}]) }, at)).resolves.toEqual({ synced: true, dust: 9n });
  expect(seen).toEqual([at]);
  await expect(walletStatus({ facade: facade([]) }, at)).resolves.toEqual({ synced: true, dust: 0n });
});
