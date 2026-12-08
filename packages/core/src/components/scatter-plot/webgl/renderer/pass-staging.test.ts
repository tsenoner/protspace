import { describe, it, expect, vi } from 'vitest';
import * as d3 from 'd3';
import type { PlotData, PlotDataPoint } from '@protspace/utils';
import type { ScalePair } from '../types';
import {
  STAGED_COLORS,
  STAGED_FORMS,
  STAGED_POSITIONS,
  STAGED_PREDICTED,
  STAGED_RECORDS,
  createPassScratch,
  gatherInPaintOrder,
  packRecords,
  stageInPaintOrder,
} from './pass-staging';
import { bucketDepthsDescending, sortIndicesByDepthDescending } from './depth-sort';
import { collectStagedRecords, createRecordTally } from './record-style-table';
import { createStageArrays } from './stage-point';
import {
  referenceRestage,
  referenceStage,
  referenceStylePass,
  type ReferenceStyle,
} from './test-support/reference-staging';

vi.mock('../color-utils', () => ({
  resolveColor: (color: string): [number, number, number] => {
    const n = parseInt(color.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  },
}));

const scales: ScalePair = {
  x: d3.scaleLinear().domain([0, 10]).range([0, 500]),
  y: d3.scaleLinear().domain([0, 10]).range([300, 0]),
};

function plotData(n: number): PlotData {
  return {
    length: n,
    xs: Float32Array.from({ length: n }, (_, i) => (i * 7) % 10),
    ys: Float32Array.from({ length: n }, (_, i) => (i * 3) % 10),
    zs: null,
    originalIndices: Int32Array.from({ length: n }, (_, i) => n - 1 - i),
    proteinIds: Array.from({ length: n }, (_, i) => `id${i}`),
  };
}

/** Staging arrays for `n` points, with texels for four labels a point. */
const stageArrays = (n: number) => createStageArrays(n, 4, new Uint8Array(n * 4 * 4));

/**
 * Getters whose every output varies by point, but the point size: a pass has
 * one, so it varies by pass.
 */
function perPointGetters(pointSize = 12): ReferenceStyle {
  const colorSets = [['#102030'], ['#405060', '#708090'], [], ['#a0b0c0', '#d0e0f0', '#123456']];
  return {
    getColors: (p: PlotDataPoint) => colorSets[p.originalIndex % 4],
    getPointSize: () => pointSize,
    getOpacity: (p: PlotDataPoint) => [0, 0.2, 0.8, 1][p.originalIndex % 4],
    getDepth: (p: PlotDataPoint) => (p.originalIndex % 6) / 6,
    getShape: (p: PlotDataPoint) => ['circle', 'diamond', 'square'][p.originalIndex % 3],
    isPredicted: (p: PlotDataPoint) => p.originalIndex % 5 === 0,
    isMultilabel: () => true,
    createStylePass() {
      return referenceStylePass(this);
    },
  };
}

describe('staging through a pass over the getters', () => {
  it('stages through the per-point getters exactly as the reference does', () => {
    const style = perPointGetters();
    for (const n of [300, 3000]) {
      const pd = plotData(n);
      const expected = stageArrays(n);
      const reference = referenceStage(style, pd, scales, n, true, expected);

      const staged = stageArrays(n);
      const order = new Uint32Array(n);
      const pass = style.createStylePass();
      const { selectedStartIndex: cut, visibleCount } = stageInPaintOrder(
        staged,
        pass,
        createPassScratch(n),
        order,
        pd,
        scales,
        n,
        true,
      );

      // A record per colour set and shape: 4 x 3.
      expect(pass.records.colors).toHaveLength(12);
      expect(Array.from(order)).toEqual(Array.from(reference.order));
      expect(cut).toBe(reference.cut);
      expect(staged).toEqual(expected);
      expect(visibleCount).toBe(Array.from(order).filter((s) => s % 4 !== 3).length);
    }
  });

  it('stages the positions the d3 scales give, to the bit', () => {
    const n = 4000;
    const pd = plotData(n);
    pd.xs = Float32Array.from({ length: n }, (_, i) => Math.sin(i * 12.9898) * 137.3);
    pd.ys = Float32Array.from({ length: n }, (_, i) => Math.cos(i * 78.233) * 0.0371);
    const odd: ScalePair = {
      x: d3.scaleLinear().domain([-144.165, 144.165]).range([40, 1873.5]),
      y: d3.scaleLinear().domain([0.03896, -0.03896]).range([12.25, 977]),
    };
    const style = perPointGetters();
    const expected = stageArrays(n);
    referenceStage(style, pd, odd, n, false, expected);
    const staged = stageArrays(n);
    const pass = style.createStylePass();
    stageInPaintOrder(staged, pass, createPassScratch(n), new Uint32Array(n), pd, odd, n, false);
    expect(staged.dataPositions).toEqual(expected.dataPositions);
  });

  it('restages styles through the per-point getters exactly as the reference does', () => {
    const n = 2500;
    const pd = plotData(n);
    const style = perPointGetters();
    const staged = stageArrays(n);
    const order = new Uint32Array(n);
    const scratch = createPassScratch(n);
    stageInPaintOrder(staged, style.createStylePass(), scratch, order, pd, scales, n, false);

    const restyled: ReferenceStyle = {
      ...perPointGetters(7),
      getColors: () => ['#ffffff', '#000000'],
    };
    // A restage leaves positions and unused texels as the stage left them.
    const expected = stageArrays(n);
    expected.dataPositions.set(staged.dataPositions);
    expected.labelColorData!.set(staged.labelColorData!);
    referenceRestage(restyled, pd, order, n, expected);
    const pass = restyled.createStylePass();
    pass.resolve(pd, n, scratch);
    gatherInPaintOrder(staged, scratch, packRecords(pass.records, staged), order, n, {
      buckets: null,
      positions: null,
      selectionActive: false,
      tally: null,
    });
    expect(staged).toEqual(expected);
  });
});

/** Resolve `style` over `pd` and sort it as the live renderer does. */
function resolveAndSort(style: ReferenceStyle, pd: PlotData, target = stageArrays(pd.length)) {
  const n = pd.length;
  const scratch = createPassScratch(n);
  const pass = style.createStylePass();
  pass.resolve(pd, n, scratch);
  const order = new Uint32Array(n);
  sortIndicesByDepthDescending(order, scratch.depth, n, scratch.sortScratch);
  return { scratch, order, packed: packRecords(pass.records, target) };
}

describe('gathering in paint order', () => {
  it.each(['sorted', 'bucketed'] as const)(
    'writes every slot as the reference stages it, with the selection cut (%s)',
    (mode) => {
      const style = perPointGetters();
      for (const n of [300, 3000]) {
        const pd = plotData(n);
        const expected = stageArrays(n);
        const reference = referenceStage(style, pd, scales, n, true, expected);

        const staged = stageArrays(n);
        const { scratch, order, packed } = resolveAndSort(style, pd, staged);
        const next =
          mode === 'bucketed'
            ? bucketDepthsDescending(scratch.depth, n, scratch.sortScratch)!
            : null;
        if (next) order.fill(0);
        const gathered = gatherInPaintOrder(staged, scratch, packed, order, n, {
          buckets: next && { ids: scratch.sortScratch, next },
          positions: { pd, scales },
          selectionActive: true,
          tally: null,
        });

        expect(Array.from(order)).toEqual(Array.from(reference.order));
        expect(gathered.selectedStartIndex).toBe(reference.cut);
        expect(staged).toEqual(expected);
        expect(gathered.visibleCount).toBe(Array.from(order).filter((s) => s % 4 !== 3).length);
        expect(gathered.changed).toBe(
          STAGED_POSITIONS | STAGED_COLORS | STAGED_FORMS | STAGED_PREDICTED,
        );
      }
    },
  );

  it('writes from depth buckets exactly what it writes in the sorted order, table or not', () => {
    const n = 2000;
    const pd = plotData(n);
    const codes = { values: [], rows: {}, count: 12 };
    const styles = [perPointGetters(), { ...perPointGetters(9), getColors: () => ['#abcdef'] }];
    for (const table of [false, true]) {
      // Each restages over what the one before staged, so it compares as it writes.
      const sorted = { ...stageArrays(n), recordIds: table ? new Float32Array(n) : null };
      const bucketed = { ...stageArrays(n), recordIds: table ? new Float32Array(n) : null };
      const order = new Uint32Array(n);
      for (const [step, style] of [...styles, ...styles].entries()) {
        const a = resolveAndSort(style, pd, sorted);
        const tallyA = table ? createRecordTally(codes) : null;
        const fromSort = gatherInPaintOrder(sorted, a.scratch, a.packed, a.order, n, {
          buckets: null,
          positions: { pd, scales },
          selectionActive: step % 2 === 0,
          tally: tallyA,
        });
        const b = resolveAndSort(style, pd, bucketed);
        const next = bucketDepthsDescending(b.scratch.depth, n, b.scratch.sortScratch)!;
        const tallyB = table ? createRecordTally(codes) : null;
        const fromBuckets = gatherInPaintOrder(bucketed, b.scratch, b.packed, order, n, {
          buckets: { ids: b.scratch.sortScratch, next },
          positions: { pd, scales },
          selectionActive: step % 2 === 0,
          tally: tallyB,
        });
        expect(Array.from(order)).toEqual(Array.from(a.order));
        expect(fromBuckets).toEqual(fromSort);
        expect(bucketed).toEqual(sorted);
        expect(tallyB).toEqual(tallyA);
      }
    }
  });

  it('cuts at the end with no selection, and with no slot at selected opacity', () => {
    const n = 200;
    const pd = plotData(n);
    const faint = { ...perPointGetters(), getOpacity: () => 0.5 };
    for (const [style, selectionActive] of [
      [perPointGetters(), false],
      [faint, true],
    ] as const) {
      const staged = stageArrays(n);
      const { scratch, order, packed } = resolveAndSort(style, pd, staged);
      const options = {
        buckets: null,
        positions: null,
        selectionActive,
        tally: null,
      };
      expect(
        gatherInPaintOrder(staged, scratch, packed, order, n, options).selectedStartIndex,
      ).toBe(n);
    }
  });

  it('reports only the arrays a restage changed', () => {
    const n = 500;
    const pd = plotData(n);
    const staged = stageArrays(n);
    const restage = (style: ReferenceStyle) => {
      const { scratch, order, packed } = resolveAndSort(style, pd, staged);
      const options = {
        buckets: null,
        positions: null,
        selectionActive: false,
        tally: null,
      };
      return gatherInPaintOrder(staged, scratch, packed, order, n, options).changed;
    };
    restage(perPointGetters());

    // The same again changes nothing.
    expect(restage(perPointGetters())).toBe(0);
    // One colour for all changes the colours, and the label counts with them.
    const recoloured = { ...perPointGetters(), getColors: () => ['#ffffff'] };
    expect(restage(recoloured)).toBe(STAGED_COLORS | STAGED_FORMS);
    // A new point size changes the forms alone.
    expect(restage({ ...recoloured, getPointSize: () => 30 })).toBe(STAGED_FORMS);
    // A new EAT flag for every point, which keeps the order, the flags alone.
    const uniform = {
      ...recoloured,
      getPointSize: () => 30,
      getOpacity: () => 1,
      getDepth: () => 0,
      isPredicted: () => false,
    };
    restage(uniform);
    expect(restage({ ...uniform, isPredicted: () => true })).toBe(STAGED_PREDICTED);
  });

  it('writes only the record id, unhidden alpha and EAT flag through a record table', () => {
    const n = 400;
    const pd = plotData(n);
    const style = perPointGetters();
    const staged = { ...stageArrays(n), recordIds: new Float32Array(n) };
    const { scratch, order, packed } = resolveAndSort(style, pd, staged);
    const codes = { values: [], rows: {}, count: 12 };
    const tally = createRecordTally(codes);
    const before = stageArrays(n);
    const { changed, visibleCount } = gatherInPaintOrder(staged, scratch, packed, order, n, {
      buckets: null,
      positions: { pd, scales },
      selectionActive: false,
      tally,
    });

    expect(changed).toBe(STAGED_POSITIONS | STAGED_COLORS | STAGED_PREDICTED | STAGED_RECORDS);
    expect(visibleCount).toBe(Array.from(order).filter((s) => s % 4 !== 3).length);
    for (let k = 0; k < n; k++) {
      const s = order[k];
      expect(staged.recordIds[k]).toBe(scratch.record[s]);
      expect(staged.colors[k * 4 + 3]).toBe(Math.fround(scratch.opacity[s]));
      expect(staged.predicted[k]).toBe(scratch.predicted[s]);
      // Colour, size, shape and label count are the table's: left as they were.
      expect(Array.from(staged.colors.subarray(k * 4, k * 4 + 3))).toEqual([0, 0, 0]);
    }
    expect(staged.sizes).toEqual(before.sizes);
    expect(staged.shapes).toEqual(before.shapes);
    expect(staged.labelCounts).toEqual(before.labelCounts);

    // The tally is what counting the staged slots afresh gives.
    const counted = collectStagedRecords(codes, staged.recordIds, staged.colors, n, [])!;
    expect(tally.named).toBe(true);
    expect(tally.drawn).toEqual(counted.drawn);
    expect(tally.firstDrawn).toEqual(counted.firstDrawn);
    expect(tally.selectedTier).toEqual(counted.selectedTier);

    // A record the codes do not name keeps no table.
    const few = createRecordTally({ ...codes, count: 5 });
    gatherInPaintOrder(staged, scratch, packed, order, n, {
      buckets: null,
      positions: null,
      selectionActive: false,
      tally: few,
    });
    expect(few.named).toBe(false);
  });
});
