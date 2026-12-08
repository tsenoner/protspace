/**
 * Staging through a {@link PointStylePass}, shared by the live render path and the
 * off-screen export so both write the same values in the same paint order: the
 * export all at once ({@link stageInPaintOrder}), the live renderer only what a
 * restage changes ({@link gatherInPaintOrder}).
 *
 * The pass resolves every slot's opacity, paint depth and style record in one
 * loop. Each record is packed once with {@link packPointStyle}, and every slot
 * copies its record's packed channels.
 */

import { clamp01, type PlotData } from '@protspace/utils';
import type { PointStylePass, PointStyleRecords, ScalePair, SlotStyleScratch } from '../types';
import { linearAxis, mapLinear, type LinearAxis } from './rescale';
import { buildPaintOrder } from './point-staging';
import { packPointStyle, type StagePointArrays, type StagePointStyleArrays } from './stage-point';
import type { RecordTally } from './record-style-table';
import { SELECTED_OPACITY_THRESHOLD } from '../../paint-depth';

/**
 * Staged alpha that may be in the selected paint tier: the opacity rounded to
 * float32, so slots near the threshold count too.
 */
export const SELECTED_TIER_MIN_ALPHA = SELECTED_OPACITY_THRESHOLD - 1e-6;

/** What a gather that writes no positions holds in their place, so its loop reads one shape. */
const NO_COORDS = new Float32Array(0);
const NO_AXIS: LinearAxis = { d0: 0, span: 1, r0: 0, r1: 1, flat: 0.5 };

/** What a pass writes, plus the depth sort's second buffer. All capacity-sized. */
interface PassScratch extends SlotStyleScratch {
  readonly sortScratch: Uint32Array;
}

export function createPassScratch(capacity: number): PassScratch {
  return {
    opacity: new Float64Array(capacity),
    depth: new Float32Array(capacity),
    record: new Int32Array(capacity),
    predicted: new Uint8Array(capacity),
    base: new Float64Array(capacity),
    sortScratch: new Uint32Array(capacity),
  };
}

export interface PackedRecords {
  /** Each record packed as a staged point would be, at the record's index. */
  channels: StagePointStyleArrays;
  /** Colours per record: a record with more than one owns label texels. */
  colorCounts: Uint32Array;
}

export function packRecords(
  records: PointStyleRecords,
  target: StagePointStyleArrays,
): PackedRecords {
  const n = records.colors.length;
  const colorCounts = new Uint32Array(n);
  let anyMulti = false;
  for (let r = 0; r < n; r++) {
    colorCounts[r] = records.colors[r].length;
    if (colorCounts[r] > 1) anyMulti = true;
  }
  const channels: StagePointStyleArrays = {
    colors: new Float32Array(n * 4),
    sizes: new Float32Array(n),
    labelCounts: new Float32Array(n),
    shapes: new Float32Array(n),
    predicted: new Float32Array(n),
    labelColorData:
      anyMulti && target.labelColorData ? new Uint8Array(n * target.maxLabels * 4) : null,
    maxLabels: target.maxLabels,
  };
  for (let r = 0; r < n; r++) {
    packPointStyle(channels, r, records.colors[r], records.shapes[r], records.pointSize, 1, false);
  }
  return { channels, colorCounts };
}

/** Write the style channels of `slot` at index `idx`, copied from its record's packed channels. */
function stageSlotStyle(
  target: StagePointStyleArrays,
  idx: number,
  scratch: SlotStyleScratch,
  packed: PackedRecords,
  slot: number,
): void {
  const r = scratch.record[slot];
  const opacity = scratch.opacity[slot];
  const { channels } = packed;
  const c = idx * 4;
  const rc = r * 4;
  target.colors[c] = channels.colors[rc];
  target.colors[c + 1] = channels.colors[rc + 1];
  target.colors[c + 2] = channels.colors[rc + 2];
  target.colors[c + 3] = clamp01(opacity);
  target.sizes[idx] = channels.sizes[r];
  target.labelCounts[idx] = channels.labelCounts[r];
  target.shapes[idx] = channels.shapes[r];
  target.predicted[idx] = scratch.predicted[slot];

  if (target.labelColorData && packed.colorCounts[r] > 1) copyLabelTexels(target, idx, packed, r);
}

/** The texels fillLabelColorTexels writes for a point at `idx` with record `r`'s colours. */
function copyLabelTexels(
  target: StagePointStyleArrays,
  idx: number,
  packed: PackedRecords,
  r: number,
): void {
  const texels = target.labelColorData!;
  const recordTexels = packed.channels.labelColorData!;
  const { maxLabels } = target;
  const n = Math.min(packed.colorCounts[r], maxLabels);
  for (let j = 0; j < n; j++) {
    const to = (idx * maxLabels + j) * 4;
    if (to >= texels.length) continue;
    const from = (r * maxLabels + j) * 4;
    texels[to] = recordTexels[from];
    texels[to + 1] = recordTexels[from + 1];
    texels[to + 2] = recordTexels[from + 2];
    texels[to + 3] = recordTexels[from + 3];
  }
}

/**
 * Stage slots `[0, count)` of `pd` far -> near, the export's way: resolve the
 * pass, sort by paint depth (see {@link buildPaintOrder}), then write each slot
 * at its sorted index. Returns the selection cut, the records as packed, and how
 * many slots are drawn (opacity above 0).
 */
export function stageInPaintOrder(
  target: StagePointArrays,
  pass: PointStylePass,
  scratch: PassScratch,
  order: Uint32Array,
  pd: PlotData,
  scales: ScalePair,
  count: number,
  selectionActive: boolean,
): { selectedStartIndex: number; packed: PackedRecords; visibleCount: number } {
  pass.resolve(pd, count, scratch);
  const packed = packRecords(pass.records, target);
  const { opacity, depth } = scratch;
  const { xs, ys } = pd;
  const xAxis = linearAxis(scales.x);
  const yAxis = linearAxis(scales.y);
  let visibleCount = 0;

  const plan = buildPaintOrder(order, depth, opacity, count, selectionActive, scratch.sortScratch);
  for (let k = 0; k < count; k++) {
    const slot = order[k];
    if (opacity[slot] > 0) visibleCount++;
    // Positions are pre-scaled.
    target.dataPositions[k * 2] = mapLinear(xAxis, xs[slot]);
    target.dataPositions[k * 2 + 1] = mapLinear(yAxis, ys[slot]);
    stageSlotStyle(target, k, scratch, packed, slot);
  }
  return { selectedStartIndex: plan.selectedStartIndex, packed, visibleCount };
}

/** Which staged arrays a gather changed: a bit per vertex buffer. */
export const STAGED_POSITIONS = 1;
export const STAGED_COLORS = 2;
/** Sizes, shapes and label counts. */
export const STAGED_FORMS = 4;
export const STAGED_PREDICTED = 8;
export const STAGED_RECORDS = 16;

/** What {@link gatherInPaintOrder} writes besides the styles, and in which order. */
interface GatherOptions {
  /**
   * Null to write in the staged `order`. Otherwise the slots' depth buckets (see
   * `bucketDepthsDescending`): the gather then writes `order` afresh, each slot
   * at its bucket's next draw index, as the counting sort would.
   */
  buckets: { ids: Uint32Array; next: Uint32Array } | null;
  /** Write positions from `pd` through `scales`, or null to keep the staged ones. */
  positions: { pd: PlotData; scales: ScalePair } | null;
  /** Find the selection cut (see `buildPaintOrder`). */
  selectionActive: boolean;
  /** With `target.recordIds`: what the record table needs, tallied as the slots are written. */
  tally: RecordTally | null;
}

interface Gathered {
  /** The `STAGED_*` bits of the arrays this changed. */
  changed: number;
  /** Slots drawn: opacity above 0. */
  visibleCount: number;
  /** Draw index of the first slot at selected opacity, or `count` (see `buildPaintOrder`). */
  selectedStartIndex: number;
}

/**
 * Write the first `count` slots, resolved into `scratch`, at their draw index:
 * the live renderer's staging. One pass, which only writes what differs from
 * what is staged and says which arrays it changed, so only those are uploaded.
 * Label texels are written without being counted: the atlas uploads whole.
 *
 * With `options.buckets` the pass runs over the slots in their own order and
 * writes each where the paint order puts it, so it reads the resolved slots
 * front to back and writes a stream per bucket, instead of reading them in
 * paint order at random. Either way slot `order[k]` ends up at draw index k.
 *
 * With `target.recordIds` the points draw through the record table, whose
 * texels give their colour, size, shape and label count: only the record id,
 * the opacity as if nothing were hidden, and the EAT flag are written. The other
 * channels keep what they hold (`RecordStyleTable` writes them if it has to drop
 * the table).
 */
export function gatherInPaintOrder(
  target: StagePointArrays,
  scratch: SlotStyleScratch,
  packed: PackedRecords,
  order: Uint32Array,
  count: number,
  options: GatherOptions,
): Gathered {
  const ids = target.recordIds;
  const tally = options.tally;
  return ids && tally
    ? gatherRecords(target, ids, tally, scratch, order, count, options)
    : gatherStyles(target, scratch, packed, order, count, options);
}

/** {@link gatherInPaintOrder} through the record table. */
function gatherRecords(
  target: StagePointArrays,
  ids: Float32Array,
  tally: RecordTally,
  scratch: SlotStyleScratch,
  order: Uint32Array,
  count: number,
  options: GatherOptions,
): Gathered {
  const { opacity, base, record } = scratch;
  const flags = scratch.predicted;
  const { colors, predicted, dataPositions } = target;
  const { positions } = options;
  const scatter = options.buckets !== null;
  const buckets = options.buckets?.ids ?? order;
  const next = options.buckets?.next ?? order;
  const { drawn, firstDrawn, selectedTier } = tally;
  const n = tally.codes.count;
  const place = positions !== null;
  const xs = positions?.pd.xs ?? NO_COORDS;
  const ys = positions?.pd.ys ?? NO_COORDS;
  const xAxis = positions ? linearAxis(positions.scales.x) : NO_AXIS;
  const yAxis = positions ? linearAxis(positions.scales.y) : NO_AXIS;
  let cut = options.selectionActive ? count : -1;
  let visibleCount = 0;
  let moved = false;
  let records = false;
  let alphas = false;
  let eat = false;
  let named = true;
  for (let i = 0; i < count; i++) {
    let k = i;
    let slot: number;
    if (scatter) {
      slot = i;
      k = next[buckets[i]]++;
      order[k] = slot;
    } else {
      slot = order[i];
    }
    const r = record[slot];
    let o = opacity[slot];
    if (o > 0) visibleCount++;
    if (k < cut && o >= SELECTED_OPACITY_THRESHOLD) cut = k;
    if (o === 0) o = base[slot];
    if (ids[k] !== r) {
      ids[k] = r;
      records = true;
    }
    const a = Math.fround(clamp01(o));
    const c = k * 4 + 3;
    if (colors[c] !== a) {
      colors[c] = a;
      alphas = true;
    }
    const p = flags[slot];
    if (predicted[k] !== p) {
      predicted[k] = p;
      eat = true;
    }
    if (place) {
      const x = Math.fround(mapLinear(xAxis, xs[slot]));
      const y = Math.fround(mapLinear(yAxis, ys[slot]));
      if (dataPositions[k * 2] !== x || dataPositions[k * 2 + 1] !== y) {
        dataPositions[k * 2] = x;
        dataPositions[k * 2 + 1] = y;
        moved = true;
      }
    }
    if (r >= 0 && r < n) {
      if (a > 0) {
        drawn[r]++;
        if (firstDrawn[r] < 0 || k < firstDrawn[r]) firstDrawn[r] = k;
      }
      if (a >= SELECTED_TIER_MIN_ALPHA) selectedTier[r]++;
    } else {
      named = false;
    }
  }
  tally.named = named;
  const changed =
    (moved ? STAGED_POSITIONS : 0) |
    (records ? STAGED_RECORDS : 0) |
    (alphas ? STAGED_COLORS : 0) |
    (eat ? STAGED_PREDICTED : 0);
  return { changed, visibleCount, selectedStartIndex: cut < 0 ? count : cut };
}

/** {@link gatherInPaintOrder} without the record table: every style channel. */
function gatherStyles(
  target: StagePointArrays,
  scratch: SlotStyleScratch,
  packed: PackedRecords,
  order: Uint32Array,
  count: number,
  options: GatherOptions,
): Gathered {
  const { opacity, record } = scratch;
  const flags = scratch.predicted;
  const { colors, sizes, labelCounts, shapes, predicted, dataPositions } = target;
  const { channels, colorCounts } = packed;
  const texels = target.labelColorData;
  const { positions } = options;
  const scatter = options.buckets !== null;
  const buckets = options.buckets?.ids ?? order;
  const next = options.buckets?.next ?? order;
  const place = positions !== null;
  const xs = positions?.pd.xs ?? NO_COORDS;
  const ys = positions?.pd.ys ?? NO_COORDS;
  const xAxis = positions ? linearAxis(positions.scales.x) : NO_AXIS;
  const yAxis = positions ? linearAxis(positions.scales.y) : NO_AXIS;
  let cut = options.selectionActive ? count : -1;
  let visibleCount = 0;
  let moved = false;
  let rgba = false;
  let forms = false;
  let eat = false;
  for (let i = 0; i < count; i++) {
    let k = i;
    let slot: number;
    if (scatter) {
      slot = i;
      k = next[buckets[i]]++;
      order[k] = slot;
    } else {
      slot = order[i];
    }
    const r = record[slot];
    const o = opacity[slot];
    if (o > 0) visibleCount++;
    if (k < cut && o >= SELECTED_OPACITY_THRESHOLD) cut = k;
    const c = k * 4;
    const rc = r * 4;
    const red = channels.colors[rc];
    const green = channels.colors[rc + 1];
    const blue = channels.colors[rc + 2];
    const a = Math.fround(clamp01(o));
    if (
      colors[c] !== red ||
      colors[c + 1] !== green ||
      colors[c + 2] !== blue ||
      colors[c + 3] !== a
    ) {
      colors[c] = red;
      colors[c + 1] = green;
      colors[c + 2] = blue;
      colors[c + 3] = a;
      rgba = true;
    }
    const size = channels.sizes[r];
    const labels = channels.labelCounts[r];
    const shape = channels.shapes[r];
    if (sizes[k] !== size || labelCounts[k] !== labels || shapes[k] !== shape) {
      sizes[k] = size;
      labelCounts[k] = labels;
      shapes[k] = shape;
      forms = true;
    }
    const p = flags[slot];
    if (predicted[k] !== p) {
      predicted[k] = p;
      eat = true;
    }
    if (place) {
      const x = Math.fround(mapLinear(xAxis, xs[slot]));
      const y = Math.fround(mapLinear(yAxis, ys[slot]));
      if (dataPositions[k * 2] !== x || dataPositions[k * 2 + 1] !== y) {
        dataPositions[k * 2] = x;
        dataPositions[k * 2 + 1] = y;
        moved = true;
      }
    }
    if (texels && colorCounts[r] > 1) copyLabelTexels(target, k, packed, r);
  }
  const changed =
    (moved ? STAGED_POSITIONS : 0) |
    (rgba ? STAGED_COLORS : 0) |
    (forms ? STAGED_FORMS : 0) |
    (eat ? STAGED_PREDICTED : 0);
  return { changed, visibleCount, selectedStartIndex: cut < 0 ? count : cut };
}

/**
 * Re-write the positions of the first `count` slots of `order` at their draw
 * index, from `pd` through `scales`: the same floats a gather would stage,
 * without resolving any style.
 */
export function stagePositions(
  target: Float32Array,
  order: Uint32Array,
  pd: PlotData,
  scales: ScalePair,
  count: number,
): void {
  const { xs, ys } = pd;
  const xAxis = linearAxis(scales.x);
  const yAxis = linearAxis(scales.y);
  for (let k = 0; k < count; k++) {
    const slot = order[k];
    target[k * 2] = mapLinear(xAxis, xs[slot]);
    target[k * 2 + 1] = mapLinear(yAxis, ys[slot]);
  }
}
