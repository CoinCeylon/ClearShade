/** A title ID is the title token's asset name: 32 bytes, written as 64 hexadecimal characters. */
export const TITLE_ID = /^[0-9a-f]{64}$/;

/** A typed or pasted title ID in its one spelling, or null when it is not a title ID. */
export function normaliseTitleId(input: string): string | null {
  const id = input.trim().toLowerCase();
  return TITLE_ID.test(id) ? id : null;
}
