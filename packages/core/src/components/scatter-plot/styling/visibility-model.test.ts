import { describe, it, expect } from 'vitest';
import type { VisualizationData, PlotDataPoint, AnnotationData } from '@protspace/utils';
import { NA_VALUE } from '@protspace/utils';
import type { VisibilityInputs, VisibilityModel } from './visibility-model';
import { computeVisibilityModel } from './visibility-model';
import { seededRandom } from '../../../test-support/seeded-random';
import { buildIdTable, rememberIdTable } from '../../../utils/id-table';

/**
 * Unit contract for the pure visibility model.
 *
 * Each `describe` block maps to a row of the design D5 semantics table
 * (openspec/changes/archive/2026-08-12-unified-visibility-model/design.md). The model must be
 * bit-for-bit identical to `createStyleGetters`' opacity semantics, so the
 * assertions below are exact (`toBe`), and the opacity tiers are deliberately
 * distinct so a tier can never silently alias another.
 *
 * Both `annotation_data` storage shapes are exercised:
 *   - Int32Array  (single-valued column; sentinel `< 0` = no value)
 *   - number[][]  (multilabel column; empty row = no value)
 */

// Distinct, non-aliasing opacities so no tier can masquerade as another.
const OPACITIES = { base: 0.8, selected: 1.0, faded: 0.2 } as const;

function makeData(
  values: (string | null)[],
  rows: AnnotationData,
  annotationKey = 'annot',
): VisualizationData {
  const n = rows.length;
  return {
    protein_ids: Array.from({ length: n }, (_, i) => `p${i}`),
    projections: [{ name: 'proj', data: new Float32Array(n * 3), dimension: 3 }],
    annotations: {
      [annotationKey]: {
        kind: 'categorical',
        values,
        colors: values.map(() => '#ff0000'),
        shapes: values.map(() => 'circle'),
      },
    },
    annotation_data: {
      [annotationKey]: rows,
    },
  };
}

function point(id: string, originalIndex: number): PlotDataPoint {
  return { id, x: 0, y: 0, originalIndex };
}

function baseInputs(overrides: Partial<VisibilityInputs> = {}): VisibilityInputs {
  return {
    data: null,
    selectedAnnotation: 'annot',
    hiddenAnnotationValues: [],
    selectedProteinIds: [],
    highlightedProteinIds: [],
    opacities: { ...OPACITIES },
    ...overrides,
  };
}

describe('computeVisibilityModel', () => {
  describe('focusedValues (Shift+hover)', () => {
    it('keeps focused and multi-label points in focus; highlight wins; zero-value base fades', () => {
      const data = makeData(['A', 'B', null], [[0], [1], [0, 1], []]);
      const model = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], highlightedProteinIds: ['p1'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p2', 2))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.selected);
      expect(model.baseOpacityOf(point('p3', 3))).toBe(OPACITIES.faded);
    });

    it('a plain out-of-focus point fades; a focused one renders at selected opacity', () => {
      const data = makeData(['A', 'B', 'C'], Int32Array.of(0, 1, 2));
      const model = computeVisibilityModel(baseInputs({ data, focusedValues: ['A'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.faded);
      expect(model.opacityOf(point('p2', 2))).toBe(OPACITIES.faded);
      expect(model.isInteractive(point('p1', 1))).toBe(true);
    });

    it('a non-empty selection outranks focus: points follow selection fading', () => {
      const data = makeData(['A', 'B', 'C'], Int32Array.of(0, 1, 2));
      const model = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], selectedProteinIds: ['p1'] }),
      );
      // Selected but out of focus → selected opacity.
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.selected);
      // In focus but not selected → faded by the selection, not lifted by focus.
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.faded);
      expect(model.opacityOf(point('p2', 2))).toBe(OPACITIES.faded);
    });

    it('a highlighted out-of-focus point keeps full (selected) opacity', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], highlightedProteinIds: ['p1'] }),
      );
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.selected);
      expect(model.baseOpacityOf(point('p1', 1))).toBe(OPACITIES.selected);
    });

    it('hidden beats focus: a legend-hidden value stays at opacity 0', () => {
      const data = makeData(['A', 'B', 'C'], Int32Array.of(0, 1, 2));
      // The focused value itself is hidden.
      const focusedHidden = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], hiddenAnnotationValues: ['A'] }),
      );
      expect(focusedHidden.opacityOf(point('p0', 0))).toBe(0);
      expect(focusedHidden.isInteractive(point('p0', 0))).toBe(false);
      // An out-of-focus hidden value stays at 0, not the faded tier.
      const otherHidden = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], hiddenAnnotationValues: ['B'] }),
      );
      expect(otherHidden.opacityOf(point('p1', 1))).toBe(0);
      expect(otherHidden.opacityOf(point('p2', 2))).toBe(OPACITIES.faded);
    });

    it('focusing N/A keeps null and literal __NA__ points in focus', () => {
      // p0 → null, p1 → literal "__NA__", p2 → 'A', p3 → out-of-range bin (resolves to N/A).
      const data = makeData([null, NA_VALUE, 'A'], Int32Array.of(0, 1, 2, 7));
      const naFocus = computeVisibilityModel(baseInputs({ data, focusedValues: [NA_VALUE] }));
      expect(naFocus.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(naFocus.opacityOf(point('p1', 1))).toBe(OPACITIES.selected);
      expect(naFocus.opacityOf(point('p3', 3))).toBe(OPACITIES.selected);
      expect(naFocus.opacityOf(point('p2', 2))).toBe(OPACITIES.faded);
      // Focusing a real value fades the N/A points.
      const aFocus = computeVisibilityModel(baseInputs({ data, focusedValues: ['A'] }));
      expect(aFocus.opacityOf(point('p0', 0))).toBe(OPACITIES.faded);
      expect(aFocus.opacityOf(point('p1', 1))).toBe(OPACITIES.faded);
      expect(aFocus.opacityOf(point('p3', 3))).toBe(OPACITIES.faded);
      expect(aFocus.opacityOf(point('p2', 2))).toBe(OPACITIES.selected);
    });
  });

  // ── #6a: reliability dimming removed — predicted points render at base
  // opacity, identical to observed points, distinguished only by the hollow
  // ring glyph (drawn elsewhere). Confidence no longer feeds opacity at all.
  describe('predicted points render at base opacity (dimming removed)', () => {
    it('a predicted point with no selection returns opacities.base and is interactive', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      data.annotation_predicted = {
        annot: [
          { value: 'A', confidence: 0, source: 'ref' },
          { value: 'B', confidence: 1, source: 'ref' },
        ],
      };
      const model = computeVisibilityModel(baseInputs({ data }));
      expect(model.baseOpacityOf(point('p0', 0))).toBe(OPACITIES.base);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
      expect(model.isInteractive(point('p0', 0))).toBe(true);
      // Low-confidence prediction gets no special treatment either — same base opacity.
      expect(model.baseOpacityOf(point('p1', 1))).toBe(OPACITIES.base);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });

    it('keeps hidden precedence and lets endpoint highlight win', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      data.annotation_predicted = {
        annot: [null, { value: 'B', confidence: 0.1, source: 'p0' }],
      };
      const highlighted = computeVisibilityModel(
        baseInputs({
          data,
          highlightedProteinIds: ['p1'],
        }),
      );
      expect(highlighted.opacityOf(point('p1', 1))).toBe(OPACITIES.selected);

      const hidden = computeVisibilityModel(
        baseInputs({
          data,
          highlightedProteinIds: ['p1'],
          hiddenAnnotationValues: ['B'],
        }),
      );
      expect(hidden.opacityOf(point('p1', 1))).toBe(0);
    });
  });

  describe('dimmedMask (EAT Dim)', () => {
    const DIMMED = { ...OPACITIES, dimmed: 0.25 };
    const data = () => makeData(['A', 'B'], Int32Array.of(0, 1, 0));
    const mask = Uint8Array.of(0, 1, 0);

    it('a dimmed point draws at the dimmed opacity and stays interactive', () => {
      const model = computeVisibilityModel(
        baseInputs({ data: data(), opacities: DIMMED, dimmedMask: mask }),
      );
      expect(model.opacityOf(point('p1', 1))).toBe(0.25);
      expect(model.baseOpacityOf(point('p1', 1))).toBe(0.25);
      expect(model.isInteractive(point('p1', 1))).toBe(true);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });

    it('hidden beats dimmed', () => {
      const model = computeVisibilityModel(
        baseInputs({
          data: data(),
          opacities: DIMMED,
          dimmedMask: mask,
          hiddenAnnotationValues: ['B'],
        }),
      );
      expect(model.opacityOf(point('p1', 1))).toBe(0);
    });

    it('a selected dimmed point keeps min(selected, dimmed); a faded one stays faded', () => {
      const model = computeVisibilityModel(
        baseInputs({
          data: data(),
          opacities: DIMMED,
          dimmedMask: Uint8Array.of(1, 1, 0),
          selectedProteinIds: ['p1'],
        }),
      );
      expect(model.opacityOf(point('p1', 1))).toBe(Math.min(OPACITIES.selected, 0.25));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.faded);
      // Marks cannot carry a dimmed point at two opacities: the selection is staged.
      expect(model.marks).toBeNull();
    });

    it('no mask: nothing dims', () => {
      const model = computeVisibilityModel(baseInputs({ data: data(), opacities: DIMMED }));
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 1 — hidden ⇒ opacity exactly 0 ───────────────────────────────────
  describe('rule 1: hidden points have opacity exactly 0', () => {
    it('Int32Array: hidden value yields exactly 0 (Object.is)', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      const op = model.opacityOf(point('p0', 0));
      expect(op).toBe(0);
    });

    it('nested array: hidden value yields exactly 0', () => {
      const data = makeData(['A', 'B'], [[0], [1]]);
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(0);
      // non-hidden sibling keeps base opacity
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 2 — hidden beats selected/highlighted ────────────────────────────
  describe('rule 2: hidden beats selection and highlight', () => {
    it('a SELECTED point whose only value is hidden → opacity 0, tier hidden', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A'], selectedProteinIds: ['p0'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(0);
      expect(model.isInteractive(point('p0', 0))).toBe(false);
    });

    it('a HIGHLIGHTED point whose only value is hidden → opacity 0', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A'], highlightedProteinIds: ['p0'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(0);
    });
  });

  // ── Rule 3 — multilabel hidden only if EVERY value hidden ──────────────────
  describe('rule 3: multilabel hidden iff every value hidden', () => {
    it('partially hidden multilabel point stays visible (base opacity)', () => {
      // p0 has values A and B; only A is hidden → still visible.
      const data = makeData(['A', 'B'], [[0, 1], [1]]);
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });

    it('fully hidden multilabel point → opacity 0', () => {
      // Use a third value C so the all-hidden hatch does NOT fire:
      // hide only A and B while C stays visible → p0 (values [A, B]) is fully hidden.
      const data3 = makeData(['A', 'B', 'C'], [[0, 1], [2]]);
      const model3 = computeVisibilityModel(
        baseInputs({ data: data3, hiddenAnnotationValues: ['A', 'B'] }),
      );
      expect(model3.opacityOf(point('p0', 0))).toBe(0);
    });

    it('two-value multilabel with all values hidden triggers all-hidden escape hatch', () => {
      // Hiding both A and B = every annotation value hidden → all-hidden hatch
      // rescues opacity (covered in rule 5).
      const data = makeData(['A', 'B'], [[0, 1], [1]]);
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A', 'B'] }),
      );
      // sanity: the two-value data triggers the hatch instead
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 4 — vacuous truth: zero-value point hidden even with empty set ────
  describe('rule 4: vacuous truth for zero-value points', () => {
    it('Int32Array sentinel -1 → hidden even with empty hidden set', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, -1));
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: [] }));
      expect(model.opacityOf(point('p1', 1))).toBe(0);
    });

    it('nested empty row [] → hidden even with empty hidden set', () => {
      const data = makeData(['A', 'B'], [[0], []]);
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: [] }));
      expect(model.opacityOf(point('p1', 1))).toBe(0);
    });
  });

  // ── CSR storage (bundle format v3) — same rule 3/4 semantics ──────────────
  describe('CSR storage: hidden iff every code hidden', () => {
    // p0 → [A, B], p1 → [C], p2 → [] (empty row), p3 → [A]
    const csr = (): AnnotationData => ({
      kind: 'csr',
      offsets: Int32Array.of(0, 2, 3, 3, 4),
      codes: Int32Array.of(0, 1, 2, 0),
      length: 4,
    });

    it('partially hidden CSR row stays visible', () => {
      const data = makeData(['A', 'B', 'C'], csr());
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });

    it('CSR row with every code hidden → opacity 0', () => {
      // C stays visible so the all-hidden escape hatch cannot fire.
      const data = makeData(['A', 'B', 'C'], csr());
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A', 'B'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(0);
      expect(model.opacityOf(point('p3', 3))).toBe(0);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });

    it('empty CSR row → hidden even with an empty hidden set', () => {
      const data = makeData(['A', 'B', 'C'], csr());
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: [] }));
      expect(model.opacityOf(point('p2', 2))).toBe(0);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 5 — all-hidden escape hatch ──────────────────────────────────────
  describe('rule 5: all-hidden escape hatch rescues opacity (not colors)', () => {
    it('every value hidden → opacity falls back to base tier, allHidden true', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A', 'B'] }),
      );
      expect(model.allHidden).toBe(true);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });

    it('all-hidden hatch still applies selection/fade tiers', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({
          data,
          hiddenAnnotationValues: ['A', 'B'],
          selectedProteinIds: ['p0'],
        }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected); // selected
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.faded); // faded
    });
  });

  // ── Rule 6 — value normalization (toInternalValue, __NA__) ─────────────────
  describe('rule 6: value normalization — null and literal __NA__ behave identically', () => {
    it('null value and literal "__NA__" value both hidden when __NA__ hidden', () => {
      // p0 value = null, p1 value = literal "__NA__", p2 value = "real"
      const data = makeData([null, '__NA__', 'real'], Int32Array.of(0, 1, 2));
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['__NA__'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(0); // null → __NA__
      expect(model.opacityOf(point('p1', 1))).toBe(0); // literal __NA__
      expect(model.opacityOf(point('p2', 2))).toBe(OPACITIES.base); // real, visible
    });
  });

  // ── Rule 7 — selection fading ──────────────────────────────────────────────
  describe('rule 7: selection fading; highlight never fades others', () => {
    it('non-empty selection fades non-selected; selected gets selected opacity', () => {
      const data = makeData(['A', 'B', 'C'], Int32Array.of(0, 1, 2));
      const model = computeVisibilityModel(baseInputs({ data, selectedProteinIds: ['p0'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.faded);
    });

    it('highlight-only: highlighted gets selected opacity, others stay base (no fade)', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, highlightedProteinIds: ['p0'], selectedProteinIds: [] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base); // NOT faded
    });
  });

  // ── Rule 8 — baseOpacityOf ignores hidden (feeds depth) ───────────────────
  describe('rule 8: baseOpacityOf ignores hidden state', () => {
    it('hidden point reports base opacity from baseOpacityOf, but 0 from opacityOf', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const hidden = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      const visible = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: [] }));
      // baseOpacityOf is identical whether or not the value is hidden.
      expect(hidden.baseOpacityOf(point('p0', 0))).toBe(OPACITIES.base);
      expect(hidden.baseOpacityOf(point('p0', 0))).toBe(visible.baseOpacityOf(point('p0', 0)));
      // opacityOf still reflects hidden.
      expect(hidden.opacityOf(point('p0', 0))).toBe(0);
    });

    it('baseOpacityOf respects selection tiers independent of hidden', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({
          data,
          hiddenAnnotationValues: ['A'],
          selectedProteinIds: ['p0'],
        }),
      );
      // p0 hidden+selected: opacity 0 but base opacity = selected tier.
      expect(model.opacityOf(point('p0', 0))).toBe(0);
      expect(model.baseOpacityOf(point('p0', 0))).toBe(OPACITIES.selected);
    });
  });

  // ── Rule 9 — "Other" never affects opacity ─────────────────────────────────
  describe('rule 9: "Other" bucket has no effect on opacity', () => {
    it('VisibilityInputs has no otherAnnotationValues input — opacity is unaffected by Other', () => {
      // Structural guarantee: the model never receives otherAnnotationValues, so
      // "Other" membership cannot change opacity/tier. A point in any category
      // resolves opacity purely from hidden + selection state.
      const data = makeData(['Alpha', 'Beta'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(baseInputs({ data }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 10 — no data / no selected annotation ⇒ no hidden filter ──────────
  describe('rule 10: no data or no annotation ⇒ no hidden filter, base/fade still apply', () => {
    it('null data → base opacity, hidden values ignored', () => {
      const model = computeVisibilityModel(
        baseInputs({ data: null, hiddenAnnotationValues: ['A'] }),
      );
      expect(model.allHidden).toBe(false);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });

    it('null data still applies selection fading', () => {
      const model = computeVisibilityModel(baseInputs({ data: null, selectedProteinIds: ['p0'] }));
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.selected);
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.faded);
    });

    it('empty selectedAnnotation → base opacity even with hidden values', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({ data, selectedAnnotation: '', hiddenAnnotationValues: ['A'] }),
      );
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });
  });

  // ── Rule 11 — interactivity is numeric opacity > 0 ─────────────────────────
  describe('rule 11: interactivity is numeric (opacity > 0)', () => {
    it('faded points are interactive under default faded > 0', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(baseInputs({ data, selectedProteinIds: ['p0'] }));
      expect(model.opacityOf(point('p1', 1))).toBe(OPACITIES.faded);
      expect(model.isInteractive(point('p1', 1))).toBe(true);
    });

    it('fadedOpacity 0 makes faded points NON-interactive (numeric, not tier-based)', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(
        baseInputs({
          data,
          selectedProteinIds: ['p0'],
          opacities: { base: 0.8, selected: 1.0, faded: 0 },
        }),
      );
      // A non-selected point under an active selection is numerically
      // non-interactive because its (faded) opacity is 0.
      expect(model.opacityOf(point('p1', 1))).toBe(0);
      expect(model.isInteractive(point('p1', 1))).toBe(false);
    });

    it('hidden points are non-interactive', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      expect(model.isInteractive(point('p0', 0))).toBe(false);
    });
  });

  // ── Edge: accessor behavior when annotation/annotation_data missing ────────
  describe('edge: selected annotation references missing data (replicate getOpacity)', () => {
    it('annotation_data lacks the selected key → every point opacity 0 (vacuous), !allHidden', () => {
      // Valid annotation entry but no annotation_data rows for it.
      const data: VisualizationData = {
        protein_ids: ['p0', 'p1'],
        projections: [
          {
            name: 'proj',
            data: Float32Array.of(0, 0, 0, 1, 1, 0),
            dimension: 3,
          },
        ],
        annotations: {
          annot: {
            kind: 'categorical',
            values: ['A', 'B'],
            colors: ['#f00', '#0f0'],
            shapes: ['circle', 'circle'],
          },
        },
        annotation_data: {}, // missing rows for 'annot'
      };
      const model = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: [] }));
      expect(model.allHidden).toBe(false);
      expect(model.opacityOf(point('p0', 0))).toBe(0);
      expect(model.opacityOf(point('p1', 1))).toBe(0);
    });

    it('annotation entry missing entirely → every point opacity 0', () => {
      const data: VisualizationData = {
        protein_ids: ['p0', 'p1'],
        projections: [
          {
            name: 'proj',
            data: Float32Array.of(0, 0, 0, 1, 1, 0),
            dimension: 3,
          },
        ],
        annotations: {}, // no 'annot' annotation
        annotation_data: { annot: Int32Array.of(0, 1) },
      };
      const model = computeVisibilityModel(baseInputs({ data }));
      expect(model.opacityOf(point('p0', 0))).toBe(0);
    });

    it('missing-data edge still rescued by all-hidden hatch when every value hidden', () => {
      // annotation present, rows missing, but every value hidden → allHidden true
      // → hidden filter ignored → base opacity (matches computeAllHidden which only
      //   inspects annotation.values + hiddenAnnotationValues).
      const data: VisualizationData = {
        protein_ids: ['p0', 'p1'],
        projections: [
          {
            name: 'proj',
            data: Float32Array.of(0, 0, 0, 1, 1, 0),
            dimension: 3,
          },
        ],
        annotations: {
          annot: {
            kind: 'categorical',
            values: ['A', 'B'],
            colors: ['#f00', '#0f0'],
            shapes: ['circle', 'circle'],
          },
        },
        annotation_data: {},
      };
      const model = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['A', 'B'] }),
      );
      expect(model.allHidden).toBe(true);
      expect(model.opacityOf(point('p0', 0))).toBe(OPACITIES.base);
    });
  });

  // ── Index forms: what the staging pass calls, with no point object ─────────
  describe('opacityAt / baseOpacityAt / isHiddenAt', () => {
    const data = makeData(['A', 'B', 'C', null], [[0], [1], [0, 2], [], [3], [9]]);
    const cases: [string, Partial<VisibilityInputs>][] = [
      ['nothing marked', {}],
      ['hidden values', { hiddenAnnotationValues: ['A', NA_VALUE] }],
      ['selection', { hiddenAnnotationValues: ['C'], selectedProteinIds: ['p1', 'p2'] }],
      ['highlight only', { highlightedProteinIds: ['p0', 'p5'] }],
      ['focus', { focusedValues: ['B'] }],
      ['all hidden', { hiddenAnnotationValues: ['A', 'B', 'C', NA_VALUE] }],
      ['missing annotation', { selectedAnnotation: 'other' }],
    ];
    for (const [name, inputs] of cases) {
      it(`match the point forms: ${name}`, () => {
        const model = computeVisibilityModel(baseInputs({ data, ...inputs }));
        // Index 6 is past the end of the data: hidden by the mask, like the point form.
        for (let i = 0; i <= 6; i++) {
          const p = point(`p${i}`, i);
          expect(model.opacityAt(i, p.id)).toBe(model.opacityOf(p));
          expect(model.baseOpacityAt(i, p.id)).toBe(model.baseOpacityOf(p));
          expect(model.isHiddenAt(i)).toBe(model.opacityOf(p) === 0);
        }
      });
    }
  });

  // ── Values form: what a per-category style table asks, once per category ───
  describe('hidesValues', () => {
    const values = ['A', 'B', 'C', null];
    // Index 6 reads past `values` (N/A); index 5 has no value.
    const rowLists = [[0], [1], [0, 2], [], [3], [6], [1, 6]];
    const storages: [string, AnnotationData][] = [
      ['int32', Int32Array.of(0, 1, 2, -1, 3, 6, 1)],
      ['dense', rowLists],
      [
        'sparse',
        {
          kind: 'sparse-multi',
          base: Int32Array.of(0, 1, -1, -1, 3, 6, -1),
          overrides: new Map([
            [2, [0, 2]],
            [6, [1, 6]],
          ]),
          length: 7,
        },
      ],
    ];
    const valuesOf = (rows: AnnotationData, i: number): string[] => {
      const codes =
        rows instanceof Int32Array
          ? rows[i] < 0
            ? []
            : [rows[i]]
          : Array.isArray(rows)
            ? rows[i]
            : ((rows as { overrides: Map<number, number[]> }).overrides.get(i) ??
              ((rows as { base: Int32Array }).base[i] < 0
                ? []
                : [(rows as { base: Int32Array }).base[i]]));
      return codes.map((c) => values[c] ?? NA_VALUE);
    };
    const hiddenSets = [[], ['A'], ['B', NA_VALUE], ['A', 'B', 'C'], ['A', 'B', 'C', NA_VALUE]];
    for (const [name, rows] of storages) {
      for (const hidden of hiddenSets) {
        it(`matches isHiddenAt: ${name} storage, hidden [${hidden.join(', ')}]`, () => {
          const data = makeData(values, rows);
          const model = computeVisibilityModel(
            baseInputs({ data, hiddenAnnotationValues: hidden }),
          );
          for (let i = 0; i < 7; i++) {
            expect(model.hidesValues(valuesOf(rows, i))).toBe(model.isHiddenAt(i));
          }
        });
      }
    }

    it('hides every category when the annotation is missing, none without data', () => {
      const data = makeData(values, Int32Array.of(0, 1));
      const missing = computeVisibilityModel(baseInputs({ data, selectedAnnotation: 'other' }));
      expect(missing.hidesValues(['A'])).toBe(true);
      expect(missing.isHiddenAt(0)).toBe(true);
      const empty = computeVisibilityModel(baseInputs({ hiddenAnnotationValues: ['A'] }));
      expect(empty.hidesValues(['A'])).toBe(false);
    });
  });

  // ── Marks by protein index agree with lookups by id ─────────────────────
  describe('marks by index', () => {
    const values = ['A', 'B', 'C'];
    const n = 300;
    const data = makeData(
      values,
      Int32Array.from({ length: n }, (_, i) => i % 3),
    );
    const ids = data.protein_ids;
    const random = seededRandom(7);
    const pick = <T>(items: readonly T[], p: number) => items.filter(() => random() < p);

    // Marked slots and interactive slots as per-id set lookups decide them.
    function expected(inputs: VisibilityInputs, oi: Int32Array | null, count: number) {
      const marked = new Set([...inputs.selectedProteinIds, ...inputs.highlightedProteinIds]);
      const hasSelection = inputs.selectedProteinIds.length > 0;
      const { base, selected, faded } = inputs.opacities;
      const slots: number[] = [];
      const interactive: number[] = [];
      for (let s = 0; s < count; s++) {
        const i = oi ? oi[s] : s;
        const isMarked = marked.has(ids[i]);
        const hidden = inputs.hiddenAnnotationValues.includes(values[i % 3]);
        const opacity = hidden ? 0 : isMarked ? selected : hasSelection ? faded : base;
        slots.push(isMarked ? 1 : 0);
        interactive.push(opacity > 0 ? 1 : 0);
      }
      return { slots, interactive };
    }

    it('matches over random selections, highlights, isolations and a faded tier of 0', () => {
      let model: VisibilityModel | undefined;
      for (let trial = 0; trial < 40; trial++) {
        const inputs = baseInputs({
          data,
          selectedProteinIds: [...pick(ids, [0, 0.01, 0.3, 1][trial % 4]), 'missing'].slice(
            trial % 8 === 0 ? 1 : 0,
          ),
          highlightedProteinIds: pick(ids, trial % 3 === 0 ? 0.05 : 0),
          hiddenAnnotationValues: pick(values, 0.3).slice(0, 2),
          opacities: { ...OPACITIES, faded: trial % 2 ? 0 : OPACITIES.faded },
        });
        // Isolation keeps a shuffled subset of the slots.
        const kept = trial % 5 < 2 ? null : Int32Array.from(pick([...ids.keys()], 0.4));
        if (kept) kept.sort(() => random() - 0.5);
        const count = kept ? kept.length : n;
        // Chained like the plot does, so the id index carries over between models.
        model = computeVisibilityModel(inputs, model);
        const want = expected(inputs, kept, count);
        expect(Array.from(model.markedSlots(ids, kept, count))).toEqual(want.slots);
        const interactive = Array.from({ length: count }, (_, s) => {
          const i = kept ? kept[s] : s;
          return model!.opacityAt(i, ids[i]) > 0 ? 1 : 0;
        });
        expect(interactive).toEqual(want.interactive);
      }
    });

    it('falls back to the ids for a repeated id or an index that does not hold the id', () => {
      const repeated = makeData(values, Int32Array.of(0, 1, 2));
      repeated.protein_ids[2] = 'p0';
      const model = computeVisibilityModel(
        baseInputs({ data: repeated, selectedProteinIds: ['p0'] }),
      );
      expect(Array.from(model.markedSlots(repeated.protein_ids, null, 3))).toEqual([1, 0, 1]);
      const other = computeVisibilityModel(baseInputs({ data, selectedProteinIds: ['p5'] }));
      expect(other.baseOpacityOf(point('p5', 0))).toBe(OPACITIES.selected);
      expect(other.baseOpacityOf(point('p0', 0))).toBe(OPACITIES.faded);
    });

    it('marks a lassoed selection like its ids, under isolation, highlights and merges', () => {
      let model: VisibilityModel | undefined;
      for (let trial = 0; trial < 30; trial++) {
        const kept = trial % 3 ? Int32Array.from(pick([...ids.keys()], 0.5)) : null;
        if (kept) kept.sort(() => random() - 0.5);
        const count = kept ? kept.length : n;
        // The lasso's ids and mask, as the plot builds them from the slots.
        const mask = new Uint8Array(n);
        const lassoed = pick([...Array(count).keys()], [0.02, 0.4, 1][trial % 3]).map((s) => {
          const i = kept ? kept[s] : s;
          mask[i] = 1;
          return ids[i];
        });
        const unchanged = mask.slice();
        // The ids come back as a copy, or merged into an earlier selection.
        const selected = trial % 4 === 3 ? [...pick(ids, 0.1), ...lassoed] : [...lassoed];
        const inputs = baseInputs({
          data,
          selectedProteinIds: selected,
          highlightedProteinIds: pick(ids, trial % 2 ? 0.05 : 0),
          hiddenAnnotationValues: pick(values, 0.3).slice(0, 2),
        });
        model = computeVisibilityModel(
          { ...inputs, selectionMask: { ids: lassoed, proteinIds: ids, mask } },
          model,
        );
        const want = expected(inputs, kept, count);
        expect(Array.from(model.markedSlots(ids, kept, count))).toEqual(want.slots);
        const interactive = Array.from({ length: count }, (_, s) => {
          const i = kept ? kept[s] : s;
          return model!.opacityAt(i, ids[i]) > 0 ? 1 : 0;
        });
        expect(interactive).toEqual(want.interactive);
        expect(mask).toEqual(unchanged);
      }
    });

    it('takes a given mask only for the same ids over the same, unrepeated protein ids', () => {
      // The mask claims p2 as well, to show when it stands in for the lookups.
      const mask = Uint8Array.from({ length: n }, (_, i) => (i === 1 || i === 2 ? 1 : 0));
      const selectionMask = { ids: ['p1'], proteinIds: ids, mask };
      const marked = (overrides: Partial<VisibilityInputs>, over = data) =>
        Array.from(
          computeVisibilityModel(
            baseInputs({ data: over, selectionMask, ...overrides }),
          ).markedSlots(over.protein_ids, null, 4),
        );
      expect(marked({ selectedProteinIds: ['p1'] })).toEqual([0, 1, 1, 0]);
      expect(marked({ selectedProteinIds: ['p1'], highlightedProteinIds: ['p0'] })).toEqual([
        1, 1, 1, 0,
      ]);
      expect(marked({ selectedProteinIds: ['p1', 'p3'] })).toEqual([0, 1, 0, 1]);
      expect(
        marked({
          selectedProteinIds: ['p1'],
          selectionMask: { ...selectionMask, proteinIds: [...ids] },
        }),
      ).toEqual([0, 1, 0, 0]);
      const repeated = makeData(values, Int32Array.of(0, 1, 2, 0));
      repeated.protein_ids[3] = 'p1';
      expect(
        marked(
          {
            selectedProteinIds: ['p1'],
            selectionMask: { ...selectionMask, proteinIds: repeated.protein_ids },
          },
          repeated,
        ),
      ).toEqual([0, 1, 0, 1]);
      expect(mask.subarray(0, 4)).toEqual(Uint8Array.of(0, 1, 1, 0));
    });

    it('builds the id index on idsUnique or the first mark, and keeps it for the same ids', () => {
      // An id repeated in place afterwards shows whether the index was built before.
      const marksAfterRepeat = (indexAhead: boolean) => {
        const fresh = makeData(values, Int32Array.of(0, 1, 2));
        const plain = computeVisibilityModel(baseInputs({ data: fresh }));
        if (indexAhead) plain.idsUnique();
        fresh.protein_ids[2] = 'p0';
        const model = computeVisibilityModel(
          baseInputs({ data: fresh, selectedProteinIds: ['p0'] }),
          plain,
        );
        return Array.from(model.markedSlots(fresh.protein_ids, null, 3));
      };
      expect(marksAfterRepeat(true)).toEqual([1, 0, 0]);
      expect(marksAfterRepeat(false)).toEqual([1, 0, 1]);
    });

    it('tells whether the ids are unique without building the id index', () => {
      const unique = makeData(values, Int32Array.of(0, 1, 2));
      const repeated = makeData(values, Int32Array.of(0, 1, 2));
      repeated.protein_ids[2] = 'p0';
      for (const [data, want] of [
        [unique, true],
        [repeated, false],
      ] as const) {
        const model = computeVisibilityModel(baseInputs({ data }));
        expect(model.idsUniqueIfIndexed()).toBeNull();
        expect(model.idsUniqueIfIndexed()).toBeNull();
        expect(model.idsUnique()).toBe(want);
        expect(model.idsUniqueIfIndexed()).toBe(want);
        expect(computeVisibilityModel(baseInputs({ data }), model).idsUniqueIfIndexed()).toBe(want);
      }
      expect(computeVisibilityModel(baseInputs()).idsUniqueIfIndexed()).toBeNull();
    });

    it('looks ids up in the index the loader built for them instead of building one', () => {
      const indexed = makeData(values, Int32Array.of(0, 1, 2));
      rememberIdTable(indexed.protein_ids, buildIdTable(indexed.protein_ids)!);
      const model = computeVisibilityModel(baseInputs({ data: indexed }));
      expect(model.idsUniqueIfIndexed()).toBe(true);
      // An id repeated in place afterwards shows the loader's index is the one in use:
      // one built now would see the repeat.
      indexed.protein_ids[2] = 'p0';
      const marked = computeVisibilityModel(
        baseInputs({ data: indexed, selectedProteinIds: ['p0'] }),
        model,
      );
      expect(Array.from(marked.markedSlots(indexed.protein_ids, null, 3))).toEqual([1, 0, 0]);
      expect(marked.idsUnique()).toBe(true);
    });

    it('marks the same points with the loader index as with its own', () => {
      const select = (fromLoader: boolean) => {
        const data = makeData(values, Int32Array.of(0, 1, 2, 0, 1));
        if (fromLoader) rememberIdTable(data.protein_ids, buildIdTable(data.protein_ids)!);
        const model = computeVisibilityModel(
          baseInputs({ data, selectedProteinIds: ['p1', 'p4'], highlightedProteinIds: ['p0'] }),
        );
        return Array.from(model.markedSlots(data.protein_ids, Int32Array.of(4, 3, 2, 1, 0), 5));
      };
      expect(select(true)).toEqual(select(false));
      expect(select(true)).toEqual([1, 0, 0, 1, 1]);
    });

    it('finds ids that share hash slots, and none it does not hold', () => {
      const count = 3000;
      const many = makeData(values, new Int32Array(count));
      // Prefixes of each other, non-ASCII and empty ids, in a table about half full.
      many.protein_ids = many.protein_ids.map((_, i) =>
        i === 0 ? '' : i % 7 ? `${'A'.repeat(i % 4)}${i}` : `Ω${i}é`,
      );
      const absent = ['A', 'Ω', 'p1', 'AA', 'A1é', '1 ', `A${count}`];
      let model: VisibilityModel | undefined;
      for (const p of [0.001, 0.2, 0.9]) {
        const selected = [...pick(many.protein_ids, p), ...absent];
        model = computeVisibilityModel(
          baseInputs({ data: many, selectedProteinIds: selected }),
          model,
        );
        const chosen = new Set(selected);
        const want = many.protein_ids.map((id) => (chosen.has(id) ? 1 : 0));
        expect(Array.from(model.markedSlots(many.protein_ids, null, count))).toEqual(want);
      }
    });
  });

  // ── The selection and highlight as one mark, for the renderer to draw ──────
  describe('marks', () => {
    const data = makeData(['A', 'B', 'C'], Int32Array.of(0, 1, 2, 0));
    const ids = ['p0', 'p1', 'p2', 'p3'];

    it('gives every point the marked or unmarked opacity, as baseOpacityAt does', () => {
      const cases: Partial<VisibilityInputs>[] = [
        { selectedProteinIds: ['p1'] },
        { selectedProteinIds: ['p1'], highlightedProteinIds: ['p3'] },
        { highlightedProteinIds: ['p3'] },
        { selectedProteinIds: ['missing'], hiddenAnnotationValues: ['A'] },
      ];
      for (const overrides of cases) {
        const model = computeVisibilityModel(baseInputs({ data, ...overrides }));
        const { marks } = model;
        expect(marks).not.toBeNull();
        const marked = model.markedSlots(ids, null, ids.length);
        ids.forEach((id, i) =>
          expect(model.baseOpacityAt(i, id)).toBe(marked[i] ? marks!.marked : marks!.unmarked),
        );
      }
    });

    it('marks the slots of the selected and highlighted ids only', () => {
      const model = computeVisibilityModel(
        baseInputs({ data, selectedProteinIds: ['p1'], highlightedProteinIds: ['p3'] }),
      );
      expect(Array.from(model.markedSlots(ids, null, 4))).toEqual([0, 1, 0, 1]);
      // Slots of a culled view name their proteins through originalIndices.
      expect(Array.from(model.markedSlots(ids, Int32Array.of(3, 2, 1), 3))).toEqual([1, 0, 1]);
      const none = computeVisibilityModel(baseInputs({ data }));
      expect(Array.from(none.markedSlots(ids, null, 4))).toEqual([0, 0, 0, 0]);
    });

    it('has none with nothing marked, or with focus deciding the rest', () => {
      expect(computeVisibilityModel(baseInputs({ data })).marks).toBeNull();
      const focused = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], highlightedProteinIds: ['p1'] }),
      );
      expect(focused.marks).toBeNull();
      // A selection fades every unmarked point whatever the focus.
      const selected = computeVisibilityModel(
        baseInputs({ data, focusedValues: ['A'], selectedProteinIds: ['p1'] }),
      );
      expect(selected.marks).toEqual({ marked: OPACITIES.selected, unmarked: OPACITIES.faded });
    });

    it('unmarked: the same hiding at base opacity, sharing the hidden mask', () => {
      const rows = Int32Array.of(0, 1, 2, 0);
      const live = makeData(['A', 'B', 'C'], rows);
      const model = computeVisibilityModel(
        baseInputs({
          data: live,
          hiddenAnnotationValues: ['B'],
          selectedProteinIds: ['p0'],
          focusedValues: ['C'],
        }),
      );
      // A rebuilt mask would see this; the shared one does not.
      rows[1] = 0;
      const { unmarked } = model;
      expect(unmarked.marks).toBeNull();
      expect(ids.map((id, i) => unmarked.opacityAt(i, id))).toEqual([
        OPACITIES.base,
        0,
        OPACITIES.base,
        OPACITIES.base,
      ]);
      expect(model.unmarked).toBe(unmarked);
      expect(unmarked.unmarked).toBe(unmarked);
    });
  });

  // ── Two-level memo support: `previous` lets the O(N) hidden mask be reused ──
  // when the mask-relevant inputs (data, selectedAnnotation, hidden ref) are
  // reference-equal, so a selection-only change never redoes the pass.
  describe('mask reuse via the optional `previous` argument', () => {
    it('reuses the prior mask on a selection-only change (data + hidden refs unchanged)', () => {
      const rows = Int32Array.of(0, 1); // p0 → 'A' (hidden), p1 → 'B'
      const data = makeData(['A', 'B'], rows);
      const hiddenRef = ['A'];
      const first = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: hiddenRef }));
      expect(first.opacityOf(point('p0', 0))).toBe(0);

      // Mutate the mask source IN PLACE (same array reference). makeData stores
      // `rows` into annotation_data by reference without copying, so the
      // in-place write reaches the live data the mask was built from. A reused
      // mask ignores this (it was already computed); a rebuilt mask would see
      // the new value and disagree. If makeData ever starts copying `rows`, this
      // test becomes vacuous — the mutation would no longer reach the mask source.
      rows[0] = 1; // p0 would map to 'B' (not hidden) if the mask were rebuilt

      const second = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: hiddenRef, selectedProteinIds: ['p0'] }),
        first,
      );
      // Reused mask → p0 still hidden → opacity 0 (hidden beats selected).
      expect(second.opacityOf(point('p0', 0))).toBe(0);
    });

    it('rebuilds the mask when the hidden-values reference changes', () => {
      const data = makeData(['A', 'B'], Int32Array.of(0, 1));
      const first = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues: ['A'] }));
      expect(first.opacityOf(point('p0', 0))).toBe(0);

      // New hidden array reference (different content) → mask must rebuild.
      const second = computeVisibilityModel(
        baseInputs({ data, hiddenAnnotationValues: ['B'] }),
        first,
      );
      expect(second.opacityOf(point('p0', 0))).toBe(OPACITIES.base); // 'A' no longer hidden
      expect(second.opacityOf(point('p1', 1))).toBe(0); // 'B' now hidden
    });

    it('rebuilds the mask when the data reference changes', () => {
      const dataA = makeData(['A', 'B'], Int32Array.of(0, 1));
      const first = computeVisibilityModel(
        baseInputs({ data: dataA, hiddenAnnotationValues: ['A'] }),
      );
      expect(first.opacityOf(point('p0', 0))).toBe(0);

      const dataB = makeData(['A', 'B'], Int32Array.of(1, 0)); // bins swapped
      const second = computeVisibilityModel(
        baseInputs({ data: dataB, hiddenAnnotationValues: ['A'] }),
        first,
      );
      expect(second.opacityOf(point('p0', 0))).toBe(OPACITIES.base); // p0 → 'B'
      expect(second.opacityOf(point('p1', 1))).toBe(0); // p1 → 'A' (hidden)
    });
  });
});

describe('interactivityKey', () => {
  const data = makeData(['A', 'B'], Int32Array.of(0, 1, 0));
  // The host hands the model the same hidden array until it changes.
  const hiddenAnnotationValues: string[] = [];

  it('holds across selection and opacity changes while every tier is above 0', () => {
    const first = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues }));
    const selected = computeVisibilityModel(
      baseInputs({ data, hiddenAnnotationValues, selectedProteinIds: ['p0'] }),
      first,
    );
    const dimmer = computeVisibilityModel(
      baseInputs({ data, hiddenAnnotationValues, opacities: { ...OPACITIES, faded: 0.05 } }),
      selected,
    );
    expect(selected.interactivityKey).toBe(first.interactivityKey);
    expect(dimmer.interactivityKey).toBe(first.interactivityKey);
  });

  it('changes with the hidden values', () => {
    const first = computeVisibilityModel(baseInputs({ data, hiddenAnnotationValues }));
    const hidden = computeVisibilityModel(
      baseInputs({ data, hiddenAnnotationValues: ['A'] }),
      first,
    );
    expect(hidden.interactivityKey).not.toBe(first.interactivityKey);
  });

  it('is the model itself while a tier a shown point can take is 0', () => {
    const inputs = baseInputs({
      data,
      hiddenAnnotationValues,
      opacities: { ...OPACITIES, faded: 0 },
    });
    const first = computeVisibilityModel(inputs);
    const selected = computeVisibilityModel({ ...inputs, selectedProteinIds: ['p0'] }, first);
    // Nothing selected or focused: no point fades, so the 0 is out of reach.
    expect(first.interactivityKey).not.toBe(first);
    expect(selected.interactivityKey).toBe(selected);
  });
});

describe('interactiveSlots', () => {
  /** `isInteractive` per slot, the definition `interactiveSlots` must match. */
  function perSlot(model: VisibilityModel, data: VisualizationData, oi: Int32Array | null) {
    const count = oi ? oi.length : data.protein_ids.length;
    const visible = new Uint8Array(count);
    let shown = 0;
    for (let s = 0; s < count; s++) {
      const i = oi ? oi[s] : s;
      if (model.opacityAt(i, data.protein_ids[i]) > 0) {
        visible[s] = 1;
        shown++;
      }
    }
    return { visible, count: shown };
  }

  it('is null exactly while a reachable tier is 0', () => {
    const data = makeData(['A', 'B'], Int32Array.of(0, 1, 0));
    const at = (overrides: Partial<VisibilityInputs>) =>
      computeVisibilityModel(baseInputs({ data, ...overrides })).interactiveSlots(null, 3);
    const zero = (tier: keyof typeof OPACITIES) => ({ opacities: { ...OPACITIES, [tier]: 0 } });

    expect(at({})).not.toBeNull();
    expect(at(zero('base'))).toBeNull();
    // Unmarked and unfocused: only base is reachable.
    expect(at(zero('faded'))).not.toBeNull();
    expect(at(zero('selected'))).not.toBeNull();
    // A selection reaches selected and faded, not base.
    expect(at({ ...zero('base'), selectedProteinIds: ['p0'] })).not.toBeNull();
    expect(at({ ...zero('faded'), selectedProteinIds: ['p0'] })).toBeNull();
    expect(at({ ...zero('selected'), selectedProteinIds: ['p0'] })).toBeNull();
    // A highlight alone reaches selected and base.
    expect(at({ ...zero('faded'), highlightedProteinIds: ['p0'] })).not.toBeNull();
    expect(at({ ...zero('base'), highlightedProteinIds: ['p0'] })).toBeNull();
    // Focus reaches selected and faded, not base.
    expect(at({ ...zero('base'), focusedValues: ['A'] })).not.toBeNull();
    expect(at({ ...zero('faded'), focusedValues: ['A'] })).toBeNull();
    // A NaN tier is not above 0.
    expect(at({ opacities: { ...OPACITIES, base: NaN } })).toBeNull();
  });

  it('matches isInteractive per slot on random data, hiding, marks, focus and opacities', () => {
    const random = seededRandom(526);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const values = ['A', 'B', 'C', null];
    const tiers = [0, 0.2, 0.8, 1];
    let fast = 0;
    let fallback = 0;
    for (let round = 0; round < 400; round++) {
      const n = 1 + Math.floor(random() * 60);
      // Codes past the values and below 0 included; multilabel rows may be empty.
      const rows: AnnotationData =
        random() < 0.5
          ? Int32Array.from({ length: n }, () => Math.floor(random() * 6) - 1)
          : Array.from({ length: n }, () =>
              Array.from({ length: Math.floor(random() * 3) }, () => Math.floor(random() * 5)),
            );
      const data = makeData(values, rows);
      const ids = data.protein_ids;
      const some = () => ids.filter(() => random() < 0.2);
      const inputs = baseInputs({
        data,
        selectedAnnotation: pick(['annot', 'annot', 'annot', '', 'missing']),
        hiddenAnnotationValues: [...values.map((v) => v ?? NA_VALUE), 'Z'].filter(
          () => random() < 0.4,
        ),
        selectedProteinIds: random() < 0.4 ? some() : [],
        highlightedProteinIds: random() < 0.3 ? some() : [],
        focusedValues: random() < 0.3 ? [pick(['A', 'B', NA_VALUE])] : null,
        opacities: { base: pick(tiers), selected: pick(tiers), faded: pick(tiers) },
      });
      const model = computeVisibilityModel(inputs);
      // Identity, or a subset in random order with an out-of-range index.
      const oi =
        random() < 0.5
          ? null
          : Int32Array.from(
              ids.map((_, i) => i).filter(() => random() < 0.7),
              (i) => (random() < 0.05 ? n + 3 : i),
            ).sort(() => random() - 0.5);
      const slots = model.interactiveSlots(oi, oi ? oi.length : n);
      if (!slots) {
        fallback++;
        continue;
      }
      fast++;
      expect(slots).toEqual(perSlot(model, data, oi));
    }
    // Both paths are exercised.
    expect(fast).toBeGreaterThan(100);
    expect(fallback).toBeGreaterThan(50);
  });
});
