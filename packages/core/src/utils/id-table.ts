/**
 * The protein id index: each protein's position in `proteinIds`, as an open-addressing
 * table over the ids' FNV-1a hashes, at most 2/3 full (4 bytes a slot: 134 MB at 21M
 * proteins, 4 MB at 573K, where a `Map` held 14 MB of heap). A slot holds `index + 1` in
 * its low bits (0 is empty) and the rest of the id's hash in the bits the index leaves
 * free, so a probe reads an id string only when those hash bits match too.
 *
 * One implementation for both threads: the v3 reader builds it in the decode worker while
 * checking the ids for a repeat, and the worker transfers it, so the scatter plot looks
 * ids up in the very table it would otherwise build itself (`rememberIdTable`). Ids from
 * anywhere else get their table built on the main thread, on first use.
 */

function hashId(id: string): number {
  let h = 0x811c9dc5;
  for (let k = 0; k < id.length; k++) h = Math.imul(h ^ id.charCodeAt(k), 0x01000193);
  return h;
}

/** The table's slot count for `count` ids: the least power of two at least 1.5x `count`. */
function tableSize(count: number): number {
  let size = 1;
  while (size < count * 1.5) size *= 2;
  return size;
}

/** A slot's layout for `count` ids: the low `bits` hold `index + 1`, `mask` selects them. */
function indexLayout(count: number): { bits: number; mask: number } {
  const bits = 32 - Math.clz32(count);
  return { bits, mask: bits === 32 ? -1 : (2 ** bits - 1) | 0 };
}

/** A hash's home slot in a table of `slotMask + 1` slots; mixed, as FNV-1a's low bits are weak. */
function homeSlot(hash: number, slotMask: number): number {
  return (hash ^ (hash >>> 15)) & slotMask;
}

/** The hash bits a slot keeps beside the index (`bits` of them are the index's). */
function hashTag(hash: number, bits: number): number {
  return bits === 32 ? 0 : (hash >>> bits) << bits;
}

/** What {@link indexIds} found: the table, or the first id that repeats an earlier one. */
type IdIndexResult =
  | { table: Int32Array; repeated: null }
  | { table: null; repeated: string }
  /** The probes ran over budget before any repeat turned up: neither is known. */
  | { table: null; repeated: null };

/**
 * Index `proteinIds`, stopping at the first id (in row order) that repeats an earlier
 * one. A slot match is confirmed by comparing the strings, so a hash collision is never
 * taken for a repeat. With `probeBudget`, gives up once the probes past each id's home
 * slot add up to more than it: ids that collide that often (a hostile file can choose
 * them) would otherwise drive it towards quadratic time.
 */
export function indexIds(proteinIds: readonly string[], probeBudget = Infinity): IdIndexResult {
  const slotMask = tableSize(proteinIds.length) - 1;
  const { bits, mask } = indexLayout(proteinIds.length);
  const table = new Int32Array(slotMask + 1);
  let budget = probeBudget;
  for (let i = 0; i < proteinIds.length; i++) {
    const id = proteinIds[i];
    const hash = hashId(id);
    const tag = hashTag(hash, bits);
    let slot = homeSlot(hash, slotMask);
    for (let at = table[slot]; at !== 0; at = table[slot]) {
      if ((at & ~mask) === tag && proteinIds[(at & mask) - 1] === id) {
        return { table: null, repeated: id };
      }
      if (--budget < 0) return { table: null, repeated: null };
      slot = (slot + 1) & slotMask;
    }
    table[slot] = tag | (i + 1);
  }
  return { table, repeated: null };
}

/** The id index of `proteinIds`, or null when an id repeats. */
export function buildIdTable(proteinIds: readonly string[]): Int32Array | null {
  return indexIds(proteinIds).table;
}

/** The index of `id` in the `proteinIds` that `table` was built over, or -1. */
export function findId(table: Int32Array, proteinIds: readonly string[], id: string): number {
  const slotMask = table.length - 1;
  const { bits, mask } = indexLayout(proteinIds.length);
  const hash = hashId(id);
  const tag = hashTag(hash, bits);
  let slot = homeSlot(hash, slotMask);
  for (let at = table[slot]; at !== 0; at = table[slot]) {
    if ((at & ~mask) === tag && proteinIds[(at & mask) - 1] === id) return (at & mask) - 1;
    slot = (slot + 1) & slotMask;
  }
  return -1;
}

/** Tables a loader built for exactly these id arrays (a new array is unknown). */
const knownTables = new WeakMap<readonly string[], Int32Array>();

/**
 * Record `table` as the id index of `proteinIds`. Only for a table {@link indexIds} built
 * over these very ids, e.g. in the decode worker: every lookup trusts it.
 */
export function rememberIdTable(proteinIds: readonly string[], table: Int32Array): void {
  knownTables.set(proteinIds, table);
}

/** The table a loader recorded for `proteinIds`, if any. */
export function rememberedIdTable(proteinIds: readonly string[]): Int32Array | undefined {
  return knownTables.get(proteinIds);
}
