/**
 * Fast hash function (djb2 variant) for generating deterministic dataset identifiers.
 * Used to scope persisted settings to specific datasets.
 */

import { isNumericAnnotation } from '../visualization/numeric-binning.js';
import { getPredictedCellValues } from '../visualization/eat-overlay.js';
import type { PredictedCell } from '../types.js';

interface DatasetHashInput {
  protein_ids: string[];
  annotations?: Record<
    string,
    {
      kind?: 'categorical' | 'numeric';
      sourceKind?: 'categorical' | 'numeric';
      values?: (string | null)[];
      numericMetadata?: {
        strategy?: string;
        binCount?: number;
        bins?: Array<{
          id?: string;
          label?: string;
          lowerBound?: number;
          upperBound?: number;
          count?: number;
        }>;
      };
    }
  >;
  numeric_annotation_data?: Record<string, ArrayLike<number | null>>;
  annotation_predicted?: Record<string, readonly (PredictedCell | null)[]>;
}

interface NumericMetadataFingerprintInput {
  strategy?: string;
  binCount?: number;
  bins?: Array<{
    id?: string;
    lowerBound?: number;
    upperBound?: number;
  }>;
}

export function djb2Hash(str: string): number {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) ^ str.charCodeAt(i);
  }
  return hash >>> 0; // Convert to unsigned 32-bit integer
}

/**
 * FNV-1a 64 carried as two 32-bit lanes instead of a BigInt.
 *
 * The BigInt form allocated one BigInt per character, which at 573K proteins is
 * millions of allocations on the main thread. The lane form is value-identical:
 * with `hash = hi * 2^32 + lo` and the prime `2^40 + 0x1b3`,
 *
 *   hash * prime = hi*2^72 + hi*0x1b3*2^32 + lo*2^40 + lo*0x1b3   (mod 2^64)
 *
 * `hi*2^72` vanishes mod 2^64; `lo*2^40 mod 2^64` is `((lo << 8) >>> 0) * 2^32`;
 * `lo*0x1b3` contributes its low word plus a carry into the high word. Every
 * intermediate stays below 2^42, so it is exact in a double.
 */
interface Fnv1a64State {
  hi: number;
  lo: number;
}

function createFNV1a64(): Fnv1a64State {
  return { hi: 0xcbf29ce4, lo: 0x84222325 };
}

function appendFNV1a64(state: Fnv1a64State, value: string): void {
  let hi = state.hi;
  let lo = state.lo;

  for (let i = 0; i < value.length; i++) {
    lo = (lo ^ value.charCodeAt(i)) >>> 0;
    const product = lo * 0x1b3;
    const nextLo = product >>> 0;
    hi = (hi * 0x1b3 + (product - nextLo) / 4294967296 + ((lo << 8) >>> 0)) >>> 0;
    lo = nextLo;
  }

  state.hi = hi;
  state.lo = lo;
}

function formatFNV1a64(state: Fnv1a64State): string {
  return state.hi.toString(16).padStart(8, '0') + state.lo.toString(16).padStart(8, '0');
}

/**
 * Bumped whenever the hash scheme changes, so hashes (and the storage keyed by them) of
 * one scheme never alias another's. v2: the order-independent row-set hash below
 * replaced sorting every protein id with `localeCompare` (13 s of a 21M-point load).
 */
const DATASET_HASH_VERSION = 'protspace-dataset-hash-v2\x04';

/**
 * Order-independent hash of a multiset of rows, in O(N) with no sort and no per-row
 * allocation. Each row is hashed on its own into two 32-bit lanes (FNV-1a style with
 * different primes, then a murmur3 finalizer), and the lanes are folded with commutative
 * operations: a wrapping sum and an xor per lane, plus the row count. The sums keep
 * duplicate rows from cancelling, which an xor alone would.
 */
interface RowSetHash {
  count: number;
  sumA: number;
  sumB: number;
  xorA: number;
  xorB: number;
}

function createRowSetHash(): RowSetHash {
  return { count: 0, sumA: 0, sumB: 0, xorA: 0, xorB: 0 };
}

// The running row hash. Module state rather than a returned pair, so hashing a row allocates nothing.
let rowA = 0;
let rowB = 0;

function beginRow(): void {
  rowA = 0x811c9dc5;
  rowB = 0x9e3779b9;
}

function mixRowWord(word: number): void {
  rowA = Math.imul(rowA ^ word, 0x01000193);
  rowB = Math.imul(rowB ^ word, 0x5bd1e995);
}

function mixRowString(value: string): void {
  let a = rowA;
  let b = rowB;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  // A char code is at most 0xffff, so this word marks the end of the string unambiguously.
  rowA = Math.imul(a ^ 0x10000, 0x01000193);
  rowB = Math.imul(b ^ 0x10000, 0x5bd1e995);
}

const numberScratch = new Float64Array(1);
const numberWords = new Uint32Array(numberScratch.buffer);

/** Missing (null or NaN) hashes as one value; -0 as 0, as `String(value)` did. */
function mixRowNumber(value: number | null): void {
  if (value == null || Number.isNaN(value)) {
    mixRowWord(0x7ff80000);
    mixRowWord(0x6e756c6c);
    return;
  }
  numberScratch[0] = value === 0 ? 0 : value;
  mixRowWord(numberWords[0]);
  mixRowWord(numberWords[1]);
}

function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return h ^ (h >>> 16);
}

function endRow(set: RowSetHash): void {
  const a = fmix32(rowA);
  const b = fmix32(rowB);
  set.count += 1;
  set.sumA = (set.sumA + a) | 0;
  set.sumB = (set.sumB + b) | 0;
  set.xorA ^= a;
  set.xorB ^= b;
}

function formatRowSetHash(set: RowSetHash): string {
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, '0');
  return `${set.count}.${hex(set.sumA)}${hex(set.sumB)}${hex(set.xorA)}${hex(set.xorB)}`;
}

function hashProteinIdSet(proteinIds: readonly string[]): string {
  const set = createRowSetHash();
  for (let i = 0; i < proteinIds.length; i++) {
    beginRow();
    mixRowString(proteinIds[i]);
    endRow(set);
  }
  return formatRowSetHash(set);
}

/**
 * Rows pair each value with its protein id, so the fingerprint follows the id-to-value
 * mapping and not the row order. A column whose length differs from the ids pairs each
 * value with its position instead.
 */
function buildNumericFingerprint(
  values: ArrayLike<number | null>,
  proteinIds?: readonly string[],
): string {
  if (values.length === 0) {
    return '';
  }

  const set = createRowSetHash();
  let nonNullCount = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    beginRow();
    if (proteinIds) mixRowString(proteinIds[index]);
    else mixRowWord(index);
    mixRowNumber(value);
    endRow(set);

    if (value == null || !Number.isFinite(value)) {
      continue;
    }

    nonNullCount += 1;
    if (value < min) min = value;
    if (value > max) max = value;
  }

  return [
    values.length,
    nonNullCount,
    nonNullCount > 0 ? min : 'none',
    nonNullCount > 0 ? max : 'none',
    formatRowSetHash(set),
  ].join('|');
}

function buildNumericMetadataFingerprint(
  numericMetadata?: NumericMetadataFingerprintInput,
): string {
  if (!numericMetadata) {
    return '';
  }

  const serializedBins = (numericMetadata.bins ?? [])
    .map((bin) =>
      [
        bin.id ?? '',
        Number.isFinite(bin.lowerBound) ? String(bin.lowerBound) : '',
        Number.isFinite(bin.upperBound) ? String(bin.upperBound) : '',
      ].join('|'),
    )
    .join('\x1f');

  return [numericMetadata.strategy ?? '', numericMetadata.binCount ?? '', serializedBins].join(
    '::',
  );
}

/** Appends the fingerprint `${id set}\x02${annotations}\x02` to `state`. */
function appendDatasetFingerprint(
  state: Fnv1a64State,
  data: DatasetHashInput,
  proteinIds: readonly string[],
): void {
  const annotationFingerprint = Object.entries(data.annotations ?? {})
    .sort(([leftName], [rightName]) => leftName.localeCompare(rightName))
    .map(([annotationName, annotation]) => {
      const isNumeric = isNumericAnnotation(annotation);
      const normalizedKind = isNumeric ? 'numeric' : (annotation.kind ?? 'categorical');
      const normalizedSourceKind = isNumeric ? 'numeric' : '';
      const categoricalValues =
        !isNumeric && Array.isArray(annotation.values)
          ? annotation.values.map((value) => value ?? '__NULL__').join('|')
          : '';
      const numericValues = data.numeric_annotation_data?.[annotationName] ?? [];
      const numericFingerprint =
        numericValues.length > 0
          ? buildNumericFingerprint(
              numericValues,
              proteinIds.length === numericValues.length ? proteinIds : undefined,
            )
          : buildNumericMetadataFingerprint(annotation.numericMetadata);

      return [
        annotationName,
        normalizedKind,
        normalizedSourceKind,
        categoricalValues,
        numericFingerprint,
      ].join('::');
    })
    .join('\x01');

  appendFNV1a64(state, hashProteinIdSet(proteinIds));
  appendFNV1a64(state, `\x02${annotationFingerprint}\x02`);
}

function buildPredictionFingerprint(data: DatasetHashInput, proteinIds: readonly string[]): string {
  return Object.entries(data.annotation_predicted ?? {})
    .sort(([leftName], [rightName]) => leftName.localeCompare(rightName))
    .map(([annotationName, cells]) => {
      const set = createRowSetHash();
      for (let index = 0; index < cells.length; index++) {
        const cell = cells[index];
        if (!cell) continue;
        beginRow();
        mixRowString(
          [
            index < proteinIds.length ? proteinIds[index] : '',
            getPredictedCellValues(cell).join('\x1d'),
            JSON.stringify(cell.scores ?? []),
            JSON.stringify(cell.evidence ?? []),
            String(cell.confidence),
            cell.source,
          ].join('\x1f'),
        );
        endRow(set);
      }
      return `${annotationName}::${set.count}::${formatRowSetHash(set)}`;
    })
    .join('\x01');
}

interface DatasetHashes {
  hash: string;
  /** The hash without predictions, which the legend keyed its storage by before. */
  legacyHash: string;
}

/** Predictions stream in last, so the state before them is the hash without them. */
function hashDataset(data: DatasetHashInput): DatasetHashes {
  const proteinIds = Array.isArray(data.protein_ids) ? data.protein_ids : [];
  const state = createFNV1a64();
  appendFNV1a64(state, DATASET_HASH_VERSION);
  appendDatasetFingerprint(state, data, proteinIds);
  const legacyHash = formatFNV1a64(state);
  appendFNV1a64(state, buildPredictionFingerprint(data, proteinIds));
  return { hash: formatFNV1a64(state), legacyHash };
}

/**
 * Callers hash on every data change, the legend's standalone path with a freshly spread
 * wrapper object (`legend.ts`), while the inner arrays keep their identity, so keying on
 * `protein_ids` identity plus the three payload references turns the repeat calls into a lookup. This is only
 * sound because no producer mutates a live dataset in place: every transform
 * (`materializeVisualizationData`, `cloneWithPredictions`, the conversion
 * pipeline) hands back fresh containers, which miss the memo and recompute.
 * The one in-place writer is `restoreDeclaredNumericAnnotations` (conversion.ts),
 * which runs inside that pipeline before any hash is taken — keep it there.
 */
interface DatasetHashMemo extends DatasetHashes {
  annotations: DatasetHashInput['annotations'];
  numericAnnotationData: DatasetHashInput['numeric_annotation_data'];
  annotationPredicted: DatasetHashInput['annotation_predicted'];
}

const datasetHashMemo = new WeakMap<readonly string[], DatasetHashMemo>();

function datasetHashes(input: string[] | DatasetHashInput): DatasetHashes {
  if (!input || (Array.isArray(input) && input.length === 0)) {
    return { hash: '0000000000000000', legacyHash: '0000000000000000' };
  }

  if (Array.isArray(input)) {
    const state = createFNV1a64();
    appendFNV1a64(state, DATASET_HASH_VERSION);
    appendFNV1a64(state, hashProteinIdSet(input));
    const hash = formatFNV1a64(state);
    return { hash, legacyHash: hash };
  }

  const memoKey = Array.isArray(input.protein_ids) ? input.protein_ids : null;
  const memo = memoKey ? datasetHashMemo.get(memoKey) : undefined;
  if (
    memo &&
    memo.annotations === input.annotations &&
    memo.numericAnnotationData === input.numeric_annotation_data &&
    memo.annotationPredicted === input.annotation_predicted
  ) {
    return memo;
  }

  const hashes = hashDataset(input);

  if (memoKey) {
    rememberDatasetHash(input, hashes.hash, hashes.legacyHash);
  }

  return hashes;
}

export function generateDatasetHash(input: string[] | DatasetHashInput): string {
  return datasetHashes(input).hash;
}

/**
 * The hash of `input` without its predictions: the legend keyed its storage by it until
 * predictions joined its hash, so it is only for moving that storage. Both hashes come
 * from one pass, so after either function the other is a memo lookup.
 */
export function generateLegacyDatasetHash(input: string[] | DatasetHashInput): string {
  return datasetHashes(input).legacyHash;
}

/**
 * Records `hash` and `legacyHash` as the hashes of `input`, so hashing `input` becomes the
 * memo lookup. For hashes computed elsewhere over the same values: the decode worker hashes
 * the dataset before posting it, and structured cloning keeps every value hashed.
 *
 * @internal Public only for core's bundle decoder. Hashes of any other values poison the
 * memo: every later hash of `input` returns them.
 */
export function rememberDatasetHash(
  input: DatasetHashInput,
  hash: string,
  legacyHash: string,
): void {
  datasetHashMemo.set(input.protein_ids, {
    annotations: input.annotations,
    numericAnnotationData: input.numeric_annotation_data,
    annotationPredicted: input.annotation_predicted,
    hash,
    legacyHash,
  });
}
