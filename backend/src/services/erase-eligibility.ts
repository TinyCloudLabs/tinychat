import type { EraseStore } from "./erase-store.js";

/**
 * The delivery worker's eligibility while an erase is unfinished: the address is not eligible, so the worker neither delivers for
 * it nor records that its grant is missing (the grant is what the erase removed), and a sweep drops any grant still stored.
 */
export function eligibleUnlessErasing(eligible: (address: string) => boolean, store: Pick<EraseStore, "isPending">): (address: string) => boolean {
  return (address) => eligible(address) && !store.isPending(address);
}
