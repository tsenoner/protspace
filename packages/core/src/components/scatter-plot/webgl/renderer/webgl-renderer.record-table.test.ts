// @vitest-environment jsdom
/**
 * A legend hide, show or recolour of a single-valued annotation rewrites the
 * per-record style table instead of re-staging the points.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PlotData, VisualizationData } from '@protspace/utils';
import { createStyleGetters, type StyleConfig } from '../../styling/style-getters';
import * as d3 from 'd3';
import { makeRenderer } from './test-support/renderer-fixture';
import { internalsOf } from './test-support/renderer-internals';
import { liveStyle } from './test-support/style-fixture';
import type { MockGLOptions } from './test-support/mock-webgl2';
import { createPerfCounters, perfCounters } from '../../../../utils/perf-counters';
import type * as PerfCounters from '../../../../utils/perf-counters';

vi.mock('../color-utils', () => ({
  resolveColor: (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255),
}));
vi.mock('../../../../utils/perf-counters', async (importOriginal) => {
  const actual = await importOriginal<typeof PerfCounters>();
  return { ...actual, perfCounters: actual.createPerfCounters() };
});

const counters = perfCounters!;

beforeEach(() => Object.assign(counters, createPerfCounters()));
afterEach(() => vi.restoreAllMocks());

const N = 2000;

function makeData(values: number, multi = false): VisualizationData {
  const names = Array.from({ length: values }, (_, i) => `c${i}`);
  const codes = Array.from({ length: N }, (_, i) => (i * 7) % values);
  return {
    protein_ids: Array.from({ length: N }, (_, i) => `P${i}`),
    projections: [{ name: 'p', data: new Float32Array(N * 2), dimension: 2 }],
    annotations: {
      fam: {
        values: names,
        colors: names.map((_, i) => `#${(0x102030 + i * 0x010101).toString(16)}`),
        shapes: names.map(() => 'circle'),
      },
    },
    annotation_data: {
      fam: multi
        ? codes.map((c, i) => (i % 5 ? [c] : [c, (c + 1) % values]))
        : Int32Array.from(codes),
    },
  };
}

function plotData(data: VisualizationData): PlotData {
  return {
    length: N,
    xs: Float32Array.from({ length: N }, (_, i) => (i * 13) % 101),
    ys: Float32Array.from({ length: N }, (_, i) => (i * 29) % 103),
    zs: null,
    originalIndices: null,
    proteinIds: data.protein_ids,
  };
}

const config: StyleConfig = {
  selectedProteinIds: [],
  highlightedProteinIds: [],
  selectedAnnotation: 'fam',
  hiddenAnnotationValues: [],
  otherAnnotationValues: [],
  sizes: { base: 30 },
  opacities: { base: 0.8, selected: 1, faded: 0.2 },
};

/** The renderer over getters the test swaps, as the scatter plot does on a legend change. */
function setup(data: VisualizationData, opts: MockGLOptions = {}) {
  let getters = createStyleGetters(data, config);
  const { renderer, gl } = makeRenderer({ ...opts, style: liveStyle(() => getters) });
  const pd = plotData(data);
  renderer.render(pd);
  expect(counters.restage).toBe(1);
  Object.assign(counters, createPerfCounters());
  return {
    renderer,
    gl,
    pd,
    /** New getters, signalled as the host does: per category, or per point. */
    restyle(next: Partial<StyleConfig>, perPoint = false) {
      getters = createStyleGetters(data, { ...config, ...next });
      if (perPoint) renderer.invalidateStyleCache();
      else renderer.invalidateCategoryStyles();
      gl.texSubImage2D.mockClear();
      renderer.render(pd);
    },
  };
}

describe('legend changes through the per-record style table', () => {
  it('hides, shows and recolours categories without re-staging the points', () => {
    const { renderer, gl, pd, restyle } = setup(makeData(9));
    expect(renderer.visiblePointCount).toBe(N);

    restyle({ hiddenAnnotationValues: ['c0', 'c4'] });
    expect(counters.restage).toBe(0);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    const shown = Array.from({ length: N }, (_, i) => (i * 7) % 9).filter(
      (c) => c !== 0 && c !== 4,
    );
    expect(renderer.visiblePointCount).toBe(shown.length);

    restyle({ hiddenAnnotationValues: [], colorMapping: { c1: '#ff00ff' } });
    expect(counters.restage).toBe(0);
    expect(renderer.visiblePointCount).toBe(N);

    // Nothing to redo on the next frame.
    gl.texSubImage2D.mockClear();
    renderer.render(pd);
    expect(counters.restage).toBe(0);
  });

  it('re-stages a hide of a category with selected points', () => {
    const { restyle } = setup(makeData(9));
    const selectedProteinIds = ['P0', 'P9'];
    restyle({ selectedProteinIds }, true);
    Object.assign(counters, createPerfCounters());
    // c3 has no selected point.
    restyle({ selectedProteinIds, hiddenAnnotationValues: ['c3'] });
    expect(counters.restage).toBe(0);
    // P0 and P9 are c0: hiding it moves them out of the selected paint tier.
    restyle({ selectedProteinIds, hiddenAnnotationValues: ['c3', 'c0'] });
    expect(counters.restage).toBe(1);
  });

  it('leaves an out-of-date paint order to the next style update', () => {
    // Fading nothing, a deselect moves only P0's depth, which the style update's
    // sample misses: it restages colours and leaves P0 sorted as selected. A
    // hide must not keep that order, so it re-stages, and staging decides.
    const { restyle } = setup(makeData(9));
    const opacities = { base: 0.8, selected: 1, faded: 0.8 };
    restyle({ opacities, selectedProteinIds: ['P0'] }, true);
    restyle({ opacities }, true);
    Object.assign(counters, createPerfCounters());
    restyle({ opacities, hiddenAnnotationValues: ['c3'] });
    expect(counters.restage).toBe(1);
  });

  it('re-stages when the sampled depths moved without a per-point invalidation', () => {
    const { restyle } = setup(makeData(9));
    restyle({ opacities: { base: 0.5, selected: 1, faded: 0.2 }, hiddenAnnotationValues: ['c3'] });
    expect(counters.restage).toBe(1);
  });

  it('re-stages a multi-label annotation, whose pie slices are per point', () => {
    const { restyle } = setup(makeData(9, true));
    restyle({ hiddenAnnotationValues: ['c0'] });
    expect(counters.restage).toBe(1);
  });

  it('re-stages when the table would not fit the device', () => {
    // 1100 categories need 3 rows of the table; this device allows 2.
    const { restyle } = setup(makeData(1100), { maxTextureSize: 2 });
    restyle({ hiddenAnnotationValues: ['c0'] });
    expect(counters.restage).toBe(1);
  });

  it('re-stages when a restyle is asked for together with a per-point change', () => {
    const { renderer, restyle } = setup(makeData(9));
    renderer.invalidatePositionCache();
    restyle({ hiddenAnnotationValues: ['c0'] });
    expect(counters).toMatchObject({ restage: 1, restagePos: 1, restageStyle: 1, morphFrame: 0 });
  });

  it('restyles over the resize map, which keeps placing the points', () => {
    const data = makeData(9);
    const state = { width: 800 };
    let getters = createStyleGetters(data, config);
    const { renderer, gl } = makeRenderer({
      style: liveStyle(() => getters),
      getScales: () => ({
        x: d3
          .scaleLinear()
          .domain([0, 101])
          .range([40, state.width - 40]),
        y: d3.scaleLinear().domain([0, 103]).range([560, 40]),
      }),
      getConfig: () => ({ width: state.width, height: 600 }),
    });
    const uniform4f = gl.uniform4f;
    const pd = plotData(data);
    const transformAfter = (step: () => void) => {
      uniform4f.mockClear();
      step();
      renderer.render(pd);
      return uniform4f.mock.calls.map((c) => c.slice(1));
    };
    transformAfter(() => {});
    Object.assign(counters, createPerfCounters());
    const resized = transformAfter(() => (state.width = 1300));
    expect(resized[0]).not.toEqual([0, 0, 1, 1]);
    const restyled = transformAfter(() => {
      getters = createStyleGetters(data, { ...config, hiddenAnnotationValues: ['c2'] });
      renderer.invalidateCategoryStyles();
    });
    expect(counters.restage).toBe(0);
    expect(restyled).toEqual(resized);
    expect(renderer.visiblePointCount).toBe(
      Array.from({ length: N }, (_, i) => (i * 7) % 9).filter((c) => c !== 2).length,
    );
  });
});

describe('a recolour through the per-record style table', () => {
  /** Two single-valued annotations over the same proteins. */
  function twoAnnotations(): VisualizationData {
    const data = makeData(9);
    const names = Array.from({ length: 5 }, (_, i) => `d${i}`);
    data.annotations.other = {
      values: names,
      colors: names.map((_, i) => `#${(0x804020 + i * 0x030303).toString(16)}`),
      shapes: names.map(() => 'circle'),
    };
    data.annotation_data.other = Int32Array.from({ length: N }, (_, i) => (i * 3) % 5);
    return data;
  }

  it('re-sorts by uploading the positions and the record ids alone', () => {
    const data = twoAnnotations();
    const zOrder = (prefix: string, n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, n - 1 - i]));
    let getters = createStyleGetters(data, { ...config, zOrderMapping: zOrder('c', 9) });
    const { renderer, gl } = makeRenderer({ style: liveStyle(() => getters) });
    const pd = plotData(data);
    renderer.render(pd);

    gl.bufferSubData.mockClear();
    const bytesBefore = renderer.uploadedBytesTotal;
    getters = createStyleGetters(data, {
      ...config,
      selectedAnnotation: 'other',
      zOrderMapping: zOrder('d', 5),
    });
    renderer.invalidateDepthOrder();
    renderer.invalidateStyleCache();
    renderer.render(pd);

    const uploads = gl.bufferSubData.mock.calls.map(([target, , data]) => [
      target,
      data.byteLength,
    ]);
    expect(uploads).toEqual([
      [gl.ARRAY_BUFFER, N * 8],
      [gl.ARRAY_BUFFER, N * 4],
    ]);
    // The record ids in the new paint order, by legend z-order.
    const { recordTable, sortOrder } = internalsOf(renderer);
    const rows = data.annotation_data.other as Int32Array;
    const ranks = Array.from(sortOrder.subarray(0, N), (s) => rows[s]);
    expect(Array.from(recordTable.ids.subarray(0, N))).toEqual(ranks);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    // Besides those 12 bytes a point, only the record table's texels.
    const texels = recordTable.staged!.texels.byteLength;
    expect(renderer.uploadedBytesTotal - bytesBefore).toBe(N * 12 + texels);
  });

  it('stages every channel itself when the device refuses the table', () => {
    // The table is 1024 texels wide; this driver refuses anything wider than 1000.
    const data = makeData(9);
    let getters = createStyleGetters(data, config);
    const { renderer, gl } = makeRenderer({
      style: liveStyle(() => getters),
      driverTextureLimit: 1000,
    });
    const pd = plotData(data);
    renderer.render(pd);
    const internals = internalsOf(renderer);
    expect(internals.recordTable.staged).toBeNull();

    gl.bufferSubData.mockClear();
    getters = createStyleGetters(data, { ...config, hiddenAnnotationValues: ['c4'] });
    renderer.invalidateCategoryStyles();
    renderer.render(pd);
    expect(internals.recordTable.staged).toBeNull();

    // As a renderer staging without a table has them: its pass hides no records.
    const plain = makeRenderer({
      style: {
        ...liveStyle(() => getters),
        createStylePass: () => {
          const { records, resolve } = getters.createStylePass();
          return { records, resolve };
        },
      },
    }).renderer;
    plain.render(pd);
    const ours = internals.stageArrays;
    const theirs = internalsOf(plain).stageArrays;
    for (const channel of ['colors', 'sizes', 'shapes', 'labelCounts', 'predicted'] as const) {
      expect(ours[channel]).toEqual(theirs[channel]);
    }
    const hidden = Array.from({ length: N }, (_, s) => s).filter((s) => (s * 7) % 9 === 4);
    expect(hidden.every((s) => ours.colors[s * 4 + 3] === 0)).toBe(true);
    // The colours went up with the hiding, as staging without a table sends them.
    const uploads = gl.bufferSubData.mock.calls.map(([, , data]) => data.byteLength);
    expect(uploads).toContain(N * 16);
  });
});
