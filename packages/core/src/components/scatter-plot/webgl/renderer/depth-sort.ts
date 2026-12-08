/**
 * Fill `order[0..count)` with 0..count-1 and sort it so points are ordered far -> near
 * (DESCENDING depth) for the painter's algorithm. Ties break by ascending original index
 * (stable). Sorts `order` in place; `depths` is indexed by original point index and is not
 * modified.
 *
 * Every sort here orders exactly as the comparator `depths[b] - depths[a] || a - b` does,
 * -0 counting as +0, with `scratch` (length >= count) as its second buffer:
 *
 * - Paint depths take few distinct values (one per category, opacity tier and EAT state),
 *   so the sort first counts them. With at most {@link MAX_DISTINCT_DEPTHS} it is one
 *   stable counting sort over those values: a pass that numbers each point's value, and a
 *   pass that writes each point at its value's next position.
 * - With more, a stable LSD radix sort on the float bits.
 * - A NaN leaves that comparator's order engine-defined, so any NaN depth hands the sort
 *   to the comparator itself.
 */

const DIGIT_BITS = 11;
const DIGIT_COUNT = 1 << DIGIT_BITS;
const DIGIT_MASK = DIGIT_COUNT - 1;

/** The most distinct depths the counting sort takes before handing over to the radix sort. */
export const MAX_DISTINCT_DEPTHS = 4096;
/** Open-addressing table for the distinct depths: a power of two, at most half full. */
const TABLE_BITS = 13;
const TABLE_SIZE = 1 << TABLE_BITS;
const TABLE_MASK = TABLE_SIZE - 1;
const MEMO_BITS = 10;
const MEMO_SIZE = 1 << MEMO_BITS;
const MEMO_MASK = MEMO_SIZE - 1;

export function sortIndicesByDepthDescending(
  order: Uint32Array,
  depths: Float32Array,
  count: number,
  scratch: Uint32Array,
): void {
  const next = bucketDepthsDescending(depths, count, scratch);
  if (next) {
    for (let i = 0; i < count; i++) order[next[scratch[i]]++] = i;
  } else {
    sortIndicesWithoutBuckets(order, depths, count, scratch);
  }
}

/**
 * The sort {@link bucketDepthsDescending} hands over to: by radix, or by the
 * comparator when a depth is NaN.
 */
export function sortIndicesWithoutBuckets(
  order: Uint32Array,
  depths: Float32Array,
  count: number,
  scratch: Uint32Array,
): void {
  for (let i = 0; i < count; i++) order[i] = i;
  if (count < 2) return;
  if (!radixSortDescending(order, depths, count, scratch)) comparatorSort(order, depths, count);
}

function comparatorSort(order: Uint32Array, depths: Float32Array, count: number): void {
  order.subarray(0, count).sort((a, b) => depths[b] - depths[a] || a - b);
}

/**
 * The key whose ascending order is descending depth. IEEE floats order like their
 * bits once negative values have every bit flipped and positive ones the sign bit;
 * a final NOT turns that ascending key into a descending one.
 */
function descendingKey(bits: number): number {
  if (bits === 0x80000000) bits = 0; // -0 sorts as +0
  return (bits & 0x80000000 ? bits : ~(bits | 0x80000000)) >>> 0;
}

/**
 * The first half of the counting sort over distinct depths: `buckets[i]` takes
 * the number of point i's depth, and the result holds each number's first draw
 * index. The second half writes the points in order, each at its number's next
 * index: `order[next[buckets[i]]++] = i` for i ascending, which is stable. Null,
 * with `buckets` scribbled on, when a depth is NaN or there are more than
 * {@link MAX_DISTINCT_DEPTHS} distinct depths: then sort with
 * {@link sortIndicesWithoutBuckets}.
 */
export function bucketDepthsDescending(
  depths: Float32Array,
  count: number,
  buckets: Uint32Array,
): Uint32Array | null {
  const bits = new Uint32Array(depths.buffer, depths.byteOffset, count);
  // table[h] is 1 + the number of the distinct key hashed to h, or 0 when free.
  const table = new Int32Array(TABLE_SIZE);
  const keys = new Uint32Array(MAX_DISTINCT_DEPTHS);
  const counts = new Uint32Array(MAX_DISTINCT_DEPTHS);
  // A direct-mapped memo of raw bits already numbered, in front of the table: points
  // come in no depth order, but from few depths. Starts with a NaN, which no lookup is.
  const memoBits = new Uint32Array(MEMO_SIZE).fill(0xffffffff);
  const memoIds = new Uint32Array(MEMO_SIZE);
  let distinct = 0;
  for (let i = 0; i < count; i++) {
    const raw = bits[i];
    if ((raw & 0x7fffffff) > 0x7f800000) return null;
    const m = (raw ^ (raw >>> MEMO_BITS) ^ (raw >>> (2 * MEMO_BITS))) & MEMO_MASK;
    let id: number;
    if (memoBits[m] === raw) {
      id = memoIds[m];
    } else {
      // The table holds bits, with -0 as +0; their descending keys are taken once, below.
      const key = raw === 0x80000000 ? 0 : raw;
      let h = Math.imul(key, 0x9e3779b1) >>> (32 - TABLE_BITS);
      for (;;) {
        const entry = table[h];
        if (entry === 0) {
          if (distinct === MAX_DISTINCT_DEPTHS) return null;
          keys[distinct] = key;
          table[h] = ++distinct;
          id = distinct - 1;
          break;
        }
        if (keys[entry - 1] === key) {
          id = entry - 1;
          break;
        }
        h = (h + 1) & TABLE_MASK;
      }
      memoBits[m] = raw;
      memoIds[m] = id;
    }
    buckets[i] = id;
    counts[id]++;
  }

  // Each distinct depth's first position: the counts of the farther ones before it.
  const sortKeys = keys.map(descendingKey);
  const ids = Array.from({ length: distinct }, (_, id) => id).sort(
    (a, b) => sortKeys[a] - sortKeys[b],
  );
  const next = new Uint32Array(distinct);
  let offset = 0;
  for (const id of ids) {
    next[id] = offset;
    offset += counts[id];
  }
  return next;
}

/** Expects `order` to hold the identity. Returns false, leaving it so, when a depth is NaN. */
function radixSortDescending(
  order: Uint32Array,
  depths: Float32Array,
  count: number,
  scratch: Uint32Array,
): boolean {
  const bits = new Uint32Array(depths.buffer, depths.byteOffset, count);
  const histograms = new Uint32Array(DIGIT_COUNT * 3);
  for (let i = 0; i < count; i++) {
    const b = bits[i];
    if ((b & 0x7fffffff) > 0x7f800000) return false;
    const key = descendingKey(b);
    histograms[key & DIGIT_MASK]++;
    histograms[DIGIT_COUNT + ((key >>> DIGIT_BITS) & DIGIT_MASK)]++;
    histograms[2 * DIGIT_COUNT + (key >>> (2 * DIGIT_BITS))]++;
  }

  let src = order;
  let dst = scratch;
  for (let pass = 0; pass < 3; pass++) {
    const base = pass * DIGIT_COUNT;
    const shift = pass * DIGIT_BITS;
    // A digit every key shares would leave the order as it is.
    if (histograms[base + ((descendingKey(bits[0]) >>> shift) & DIGIT_MASK)] === count) continue;

    let offset = 0;
    for (let d = 0; d < DIGIT_COUNT; d++) {
      const n = histograms[base + d];
      histograms[base + d] = offset;
      offset += n;
    }
    for (let i = 0; i < count; i++) {
      const idx = src[i];
      dst[histograms[base + ((descendingKey(bits[idx]) >>> shift) & DIGIT_MASK)]++] = idx;
    }
    const swap = src;
    src = dst;
    dst = swap;
  }
  if (src !== order) order.set(src.subarray(0, count));
  return true;
}
