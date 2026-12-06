import { describe, it, expect } from 'vitest';
import {
  djb2Hash,
  generateDatasetHash,
  generateLegacyDatasetHash,
  rememberDatasetHash,
} from './data-hash';

describe('djb2Hash', () => {
  // Pinned outputs, not just shape checks: djb2Hash seeds the numeric-binning `signature`
  // and `topologySignature`, which are persisted in bundle settings and localStorage and
  // compared on reload (legend.ts). A silent algorithm change would drop saved settings.
  it.each([
    ['', 5381],
    ['hello', 178056679],
    ['test string with many characters', 3273211445],
    ['hello\x00world', 2995089509],
    ['こんにちは', 3260587904],
    ['quantile::bin-0|0|1::bin-1|1|2', 922817849],
  ])('hashes %j to %i', (input, expected) => {
    expect(djb2Hash(input)).toBe(expected);
  });

  it('should return different hashes for different inputs', () => {
    const hash1 = djb2Hash('hello');
    const hash2 = djb2Hash('world');
    expect(hash1).not.toBe(hash2);
  });

  it('should produce different hashes for similar strings', () => {
    const hash1 = djb2Hash('abcdefghijklmnopqrstuvwxyz');
    const hash2 = djb2Hash('abcdefghijklmnopqrstuvwxyzz');
    expect(hash1).not.toBe(hash2);
  });

  it('should handle special characters', () => {
    const hash1 = djb2Hash('hello\x00world');
    const hash2 = djb2Hash('helloworld');
    expect(hash1).not.toBe(hash2);
  });
});

describe('generateDatasetHash', () => {
  it('should return a zeroed 64-bit hash for empty array', () => {
    const result = generateDatasetHash([]);
    expect(result).toBe('0000000000000000');
  });

  it('should return consistent hash for the same protein IDs', () => {
    const proteins = ['P12345', 'Q67890', 'O11111'];
    const hash1 = generateDatasetHash(proteins);
    const hash2 = generateDatasetHash(proteins);
    expect(hash1).toBe(hash2);
  });

  it('should return the same hash regardless of input order', () => {
    const hash1 = generateDatasetHash(['P12345', 'Q67890', 'O11111']);
    const hash2 = generateDatasetHash(['O11111', 'P12345', 'Q67890']);
    const hash3 = generateDatasetHash(['Q67890', 'O11111', 'P12345']);
    expect(hash1).toBe(hash2);
    expect(hash2).toBe(hash3);
  });

  it('should return different hashes for different protein sets', () => {
    const hash1 = generateDatasetHash(['P12345', 'Q67890']);
    const hash2 = generateDatasetHash(['P12345', 'Q67891']);
    expect(hash1).not.toBe(hash2);
  });

  it('should handle single protein ID', () => {
    const result = generateDatasetHash(['P12345']);
    expect(result).toMatch(/^[0-9a-f]{16}$/);
    expect(result).not.toBe('0000000000000000');
  });

  it('should differentiate between similar protein ID combinations', () => {
    const hash1 = generateDatasetHash(['AB', 'CD']);
    const hash2 = generateDatasetHash(['ABC', 'D']);
    const hash3 = generateDatasetHash(['A', 'BCD']);
    expect(hash1).not.toBe(hash2);
    expect(hash2).not.toBe(hash3);
    expect(hash1).not.toBe(hash3);
  });

  it('should not mutate the input array', () => {
    const proteins = ['Z99999', 'A00001', 'M50000'];
    const originalOrder = [...proteins];
    generateDatasetHash(proteins);
    expect(proteins).toEqual(originalOrder);
  });

  it('should handle duplicate protein IDs', () => {
    const hash1 = generateDatasetHash(['P12345', 'P12345', 'Q67890']);
    const hash2 = generateDatasetHash(['P12345', 'Q67890']);
    expect(hash1).not.toBe(hash2);
  });

  it('should include raw numeric annotation data in dataset fingerprinting', () => {
    const baseDataset = {
      protein_ids: ['P1', 'P2'],
      annotations: {
        length: {
          kind: 'numeric' as const,
          values: [],
        },
      },
      numeric_annotation_data: {
        length: new Float64Array([10, 20]),
      },
    };

    const changedNumericDataset = {
      ...baseDataset,
      numeric_annotation_data: {
        length: new Float64Array([10, 21]),
      },
    };

    expect(generateDatasetHash(baseDataset)).not.toBe(generateDatasetHash(changedNumericDataset));
  });

  it('hashes a NaN in a typed column like the null an array used to hold', () => {
    // Settings persisted before numeric columns became Float64Array are keyed by this
    // hash, so the missing-value spelling must not change it.
    const dataset = (length: ArrayLike<number | null>) => ({
      protein_ids: ['P1', 'P2'],
      annotations: { length: { kind: 'numeric' as const, values: [] } },
      numeric_annotation_data: { length },
    });

    expect(generateDatasetHash(dataset(new Float64Array([10, NaN])))).toBe(
      generateDatasetHash(dataset([10, null])),
    );
  });

  it('changes when EAT value, confidence, or source changes', () => {
    const base = {
      protein_ids: ['P1', 'P2'],
      annotations: {},
      annotation_predicted: {
        ec: [null, { value: '1.1.1.1', confidence: 0.8, source: 'P1' }],
      },
    };
    expect(generateDatasetHash(base)).not.toBe(
      generateDatasetHash({
        ...base,
        annotation_predicted: {
          ec: [null, { value: '1.1.1.1', confidence: 0.81, source: 'P1' }],
        },
      }),
    );
    expect(generateDatasetHash(base)).not.toBe(
      generateDatasetHash({
        ...base,
        annotation_predicted: {
          ec: [null, { value: '2.2.2.2', confidence: 0.8, source: 'P1' }],
        },
      }),
    );
    expect(generateDatasetHash(base)).not.toBe(
      generateDatasetHash({
        ...base,
        annotation_predicted: {
          ec: [null, { value: '1.1.1.1', confidence: 0.8, source: 'REF' }],
        },
      }),
    );
  });

  it('ignores materialized numeric bin labels when raw numeric data is unchanged', () => {
    const baseDataset = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: {
        length: {
          kind: 'categorical' as const,
          sourceKind: 'numeric' as const,
          values: ['1 - <2', '2 - 3'],
        },
      },
      numeric_annotation_data: {
        length: new Float64Array([1, 2, 3]),
      },
    };

    const rebinnedDataset = {
      ...baseDataset,
      annotations: {
        length: {
          kind: 'categorical' as const,
          sourceKind: 'numeric' as const,
          values: ['1 - <1.6667', '1.6667 - <2.3333', '2.3333 - 3'],
        },
      },
    };

    expect(generateDatasetHash(baseDataset)).toBe(generateDatasetHash(rebinnedDataset));
  });

  it('treats raw and materialized numeric annotations as the same dataset', () => {
    const rawDataset = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: {
        length: {
          kind: 'numeric' as const,
          values: [],
        },
      },
      numeric_annotation_data: {
        length: new Float64Array([1, 2, 3]),
      },
    };

    const materializedDataset = {
      ...rawDataset,
      annotations: {
        length: {
          kind: 'categorical' as const,
          sourceKind: 'numeric' as const,
          values: ['1 - <2', '2 - 3'],
        },
      },
    };

    expect(generateDatasetHash(rawDataset)).toBe(generateDatasetHash(materializedDataset));
  });

  it('falls back to numeric metadata when raw numeric arrays are unavailable', () => {
    const materializedOnlyDataset = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: {
        length: {
          kind: 'categorical' as const,
          sourceKind: 'numeric' as const,
          values: ['1 - 2', '2 - 3'],
          numericMetadata: {
            strategy: 'linear',
            binCount: 2,
            bins: [
              { id: 'num:linear:1:2', label: '1 - 2', lowerBound: 1, upperBound: 2, count: 2 },
              { id: 'num:linear:2:3', label: '2 - 3', lowerBound: 2, upperBound: 3, count: 1 },
            ],
          },
        },
      },
    };

    const changedTopologyDataset = {
      ...materializedOnlyDataset,
      annotations: {
        length: {
          ...materializedOnlyDataset.annotations.length,
          numericMetadata: {
            ...materializedOnlyDataset.annotations.length.numericMetadata,
            bins: [
              {
                id: 'num:linear:1:1.5',
                label: '1 - 1.5',
                lowerBound: 1,
                upperBound: 1.5,
                count: 1,
              },
              {
                id: 'num:linear:1.5:3',
                label: '1.5 - 3',
                lowerBound: 1.5,
                upperBound: 3,
                count: 2,
              },
            ],
          },
        },
      },
    };

    expect(generateDatasetHash(materializedOnlyDataset)).not.toBe(
      generateDatasetHash(changedTopologyDataset),
    );
  });

  it('ignores numeric metadata label and count changes when topology is unchanged', () => {
    const baseDataset = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: {
        length: {
          kind: 'categorical' as const,
          sourceKind: 'numeric' as const,
          values: ['1 - 2', '2 - 3'],
          numericMetadata: {
            strategy: 'linear',
            binCount: 2,
            bins: [
              { id: 'num:linear:1:2', label: '1 - 2', lowerBound: 1, upperBound: 2, count: 2 },
              { id: 'num:linear:2:3', label: '2 - 3', lowerBound: 2, upperBound: 3, count: 1 },
            ],
          },
        },
      },
    };

    const changedLabelsAndCounts = {
      ...baseDataset,
      annotations: {
        length: {
          ...baseDataset.annotations.length,
          numericMetadata: {
            ...baseDataset.annotations.length.numericMetadata,
            bins: [
              {
                id: 'num:linear:1:2',
                label: 'low range',
                lowerBound: 1,
                upperBound: 2,
                count: 999,
              },
              {
                id: 'num:linear:2:3',
                label: 'high range',
                lowerBound: 2,
                upperBound: 3,
                count: 0,
              },
            ],
          },
        },
      },
    };

    expect(generateDatasetHash(baseDataset)).toBe(generateDatasetHash(changedLabelsAndCounts));
  });

  it('detects numeric changes beyond the first chunk of values', () => {
    const numericValues = Array.from({ length: 80 }, (_, index) => index + 1);
    const baseDataset = {
      protein_ids: numericValues.map((value) => `P${value}`),
      annotations: {
        length: {
          kind: 'numeric' as const,
          values: [],
        },
      },
      numeric_annotation_data: {
        length: numericValues,
      },
    };

    const changedNumericDataset = {
      ...baseDataset,
      numeric_annotation_data: {
        length: numericValues.map((value, index) => (index === 79 ? 999 : value)),
      },
    };

    expect(generateDatasetHash(baseDataset)).not.toBe(generateDatasetHash(changedNumericDataset));
  });

  it('treats raw numeric datasets with the same protein-to-value mapping as identical regardless of row order', () => {
    const orderedDataset = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: {
        length: {
          kind: 'numeric' as const,
          values: [],
        },
      },
      numeric_annotation_data: {
        length: new Float64Array([10, 20, 30]),
      },
    };

    const reorderedDataset = {
      protein_ids: ['P3', 'P1', 'P2'],
      annotations: orderedDataset.annotations,
      numeric_annotation_data: {
        length: new Float64Array([30, 10, 20]),
      },
    };

    expect(generateDatasetHash(orderedDataset)).toBe(generateDatasetHash(reorderedDataset));
  });

  it('reuses one numeric index order for EAT rows without per-track object maps', () => {
    // The Proxy guard is structural: a per-track `.map` trips it at any row count, so a
    // small dataset proves the same thing as the 500k design target without the cost.
    const size = 5_000;
    const forbidMap = <T>(values: T[], label: string): T[] =>
      new Proxy(values, {
        get(target, property, receiver) {
          if (property === 'map')
            throw new Error(`${label} must stream through shared index order`);
          return Reflect.get(target, property, receiver);
        },
      });
    const proteinIds = forbidMap(
      Array.from({ length: size }, (_, index) => `P${String(size - index).padStart(6, '0')}`),
      'protein ids',
    );
    const predictions = forbidMap<{ value: string; confidence: number; source: string } | null>(
      new Array(size).fill(null),
      'prediction cells',
    );
    predictions[size - 1] = {
      value: '1.1.1.1',
      confidence: 0.9,
      source: proteinIds[0],
    };
    const confidence = new Float64Array(size).fill(NaN);
    confidence[size - 1] = 0.9;

    const hash = generateDatasetHash({
      protein_ids: proteinIds,
      annotations: {
        ec__eat_confidence: {
          kind: 'numeric',
          values: [],
        },
      },
      numeric_annotation_data: { ec__eat_confidence: confidence },
      annotation_predicted: { ec: predictions },
    });

    expect(hash).toMatch(/^[0-9a-f]{16}$/);
  });
});

/** Deterministic LCG so a failure is reproducible from the seed alone. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 4294967296;
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

describe('generateDatasetHash order-independent row-set hash', () => {
  it('gives 10k random and adversarial single ids distinct, stable hashes', () => {
    const random = createRandom(0x5eed);
    const corpus = new Set([
      '',
      'a',
      '\x00',
      '\uffff',
      '\ud800', // lone high surrogate
      '\udfff', // lone low surrogate
      '\u{1F600}', // astral pair
      'こんにちは',
      'P12345\x1fP67890',
      'x'.repeat(200_000),
    ]);
    for (let index = 0; index < 10_000; index++) {
      const length = Math.floor(random() * 40);
      let value = '';
      for (let position = 0; position < length; position++) {
        value += String.fromCharCode(Math.floor(random() * 0x10000));
      }
      corpus.add(value);
    }

    const hashes = new Set<string>();
    for (const value of corpus) {
      const hash = generateDatasetHash([value]);
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
      expect(generateDatasetHash([value])).toBe(hash);
      hashes.add(hash);
    }
    expect(hashes.size).toBe(corpus.size);
  });

  it('ignores row order on collation-sensitive and random id sets', () => {
    const random = createRandom(0xc011a);
    const alphabet = [...'abcXYZ0189-_.', 'é', 'ü', '漢', 'ß', ' ', '\u{1F600}'];
    const corpora: string[][] = [
      ['a', 'A', 'B', 'b', 'ä', 'z', 'Z'],
      ['P1', 'p1', 'P10', 'P2', 'P-1', 'P_1', 'P.1'],
      ['', 'a', '', 'a'],
      ['résumé', 'resume', 'RESUME', 'Résumé'],
    ];
    for (let index = 0; index < 200; index++) {
      const size = 1 + Math.floor(random() * 30);
      corpora.push(
        Array.from({ length: size }, () => {
          const length = 1 + Math.floor(random() * 6);
          let value = '';
          for (let position = 0; position < length; position++) {
            value += alphabet[Math.floor(random() * alphabet.length)];
          }
          return value;
        }),
      );
    }

    for (const proteinIds of corpora) {
      const hash = generateDatasetHash({ protein_ids: proteinIds });
      expect(generateDatasetHash({ protein_ids: shuffled(proteinIds, random) })).toBe(hash);
      expect(generateDatasetHash(shuffled(proteinIds, random))).toBe(
        generateDatasetHash(proteinIds),
      );
    }
  });

  it('ignores row order across ids, numeric data and predictions together', () => {
    const random = createRandom(0xa11);
    const size = 200;
    const ids = Array.from({ length: size }, (_, index) => `A0A${index.toString(36)}`);
    const lengths = ids.map((_, index) => (index % 7 === 0 ? NaN : index * 1.5));
    const cells = ids.map((id, index) =>
      index % 5 === 0 ? { value: `ec${index % 3}`, confidence: 0.5, source: id } : null,
    );
    const build = (order: number[]) => ({
      protein_ids: order.map((index) => ids[index]),
      annotations: { length: { kind: 'numeric' as const, values: [] } },
      numeric_annotation_data: { length: new Float64Array(order.map((index) => lengths[index])) },
      annotation_predicted: { ec: order.map((index) => cells[index]) },
    });
    const identity = ids.map((_, index) => index);
    const base = build(identity);
    const permuted = build(shuffled(identity, random));

    expect(generateDatasetHash(permuted)).toBe(generateDatasetHash(base));
    expect(generateLegacyDatasetHash(permuted)).toBe(generateLegacyDatasetHash(base));
  });

  it('changes when an id, a value, a pairing or the count changes', () => {
    const base = {
      protein_ids: ['P1', 'P2', 'P3'],
      annotations: { length: { kind: 'numeric' as const, values: [] } },
      numeric_annotation_data: { length: new Float64Array([10, 20, 30]) },
    };
    const hash = generateDatasetHash(base);

    expect(generateDatasetHash({ ...base, protein_ids: ['P1', 'P2', 'P4'] })).not.toBe(hash);
    expect(
      generateDatasetHash({
        ...base,
        numeric_annotation_data: { length: new Float64Array([10, 20, 31]) },
      }),
    ).not.toBe(hash);
    // Same ids and same values, but P1 and P2 swap values.
    expect(
      generateDatasetHash({
        ...base,
        numeric_annotation_data: { length: new Float64Array([20, 10, 30]) },
      }),
    ).not.toBe(hash);
    expect(generateDatasetHash(['P1', 'P2'])).not.toBe(generateDatasetHash(['P1', 'P2', 'P2']));
    // An xor-only combine would cancel the duplicated pair.
    expect(generateDatasetHash(['P1', 'P2', 'P2'])).not.toBe(generateDatasetHash(['P1']));
    expect(generateDatasetHash(['P1', 'P1', 'P2', 'P2'])).not.toBe(
      generateDatasetHash(['P3', 'P3']),
    );
  });

  it('pins the stored values of a dataset with annotations, numeric data and predictions', () => {
    const dataset = {
      protein_ids: ['P2', 'P1', 'P3'],
      annotations: {
        family: { kind: 'categorical' as const, values: ['a', 'b', null] },
        length: { kind: 'numeric' as const, values: [] },
      },
      numeric_annotation_data: { length: new Float64Array([30, 10, 20]) },
    };
    const predictions = {
      family: [null, null, { value: 'a', confidence: 0.8, source: 'P1' }],
    };

    const hash = generateDatasetHash(dataset);
    expect(hash).toBe('b24a6df957e3c283');
    expect(generateDatasetHash({ ...dataset, annotation_predicted: predictions })).toBe(
      '61b29d20a92d5de9',
    );
    // The hash without predictions, which the legend moves its older storage from.
    expect(generateLegacyDatasetHash({ ...dataset, annotation_predicted: predictions })).toBe(hash);
    expect(generateLegacyDatasetHash(dataset)).toBe(hash);
  });
});

describe('generateDatasetHash memoization', () => {
  const buildDataset = () => ({
    protein_ids: ['P3', 'P1', 'P2'],
    annotations: { length: { kind: 'numeric' as const, values: [] } },
    numeric_annotation_data: { length: new Float64Array([30, 10, 20]) },
    annotation_predicted: {
      ec: [null, { value: '1.1.1.1', confidence: 0.8, source: 'P1' }, null],
    },
  });

  it('returns the freshly computed hash on a repeat call with the same references', () => {
    const dataset = buildDataset();
    const memoized = generateDatasetHash(dataset);
    // Structurally identical, but every reference is new, so this cannot hit the memo.
    expect(memoized).toBe(generateDatasetHash(buildDataset()));
    expect(generateDatasetHash(dataset)).toBe(memoized);
  });

  it('recomputes when annotations, numeric data, or predictions are replaced', () => {
    const dataset = buildDataset();
    const baseline = generateDatasetHash(dataset);

    expect(
      generateDatasetHash({
        ...dataset,
        numeric_annotation_data: { length: new Float64Array([30, 10, 21]) },
      }),
    ).not.toBe(baseline);

    expect(
      generateDatasetHash({
        ...dataset,
        annotations: { length: { kind: 'categorical' as const, values: ['a', 'b'] } },
      }),
    ).not.toBe(baseline);

    expect(
      generateDatasetHash({
        ...dataset,
        annotation_predicted: {
          ec: [null, { value: '9.9.9.9', confidence: 0.8, source: 'P1' }, null],
        },
      }),
    ).not.toBe(baseline);

    // The original references still resolve to the original hash.
    expect(generateDatasetHash(dataset)).toBe(baseline);
  });
});

describe('rememberDatasetHash', () => {
  const dataset = () => ({
    protein_ids: ['P2', 'P1'],
    annotations: { ec: { kind: 'categorical' as const, values: ['1.1.1.1', null] } },
    numeric_annotation_data: { length: new Float64Array([10, 20]) },
  });

  it('serves the remembered hashes for the same payloads', () => {
    const data = dataset();
    rememberDatasetHash(data, 'remembered', 'remembered-legacy');
    expect(generateDatasetHash(data)).toBe('remembered');
    expect(generateDatasetHash({ ...data })).toBe('remembered');
    expect(generateLegacyDatasetHash({ ...data })).toBe('remembered-legacy');
  });

  it('recomputes once a payload is replaced', () => {
    const data = dataset();
    const computed = generateDatasetHash(dataset());
    rememberDatasetHash(data, 'remembered', 'remembered-legacy');
    expect(generateDatasetHash({ ...data, annotations: { ...data.annotations } })).toBe(computed);
  });
});
