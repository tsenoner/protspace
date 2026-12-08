import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  generateDatasetHash,
  generateLegacyDatasetHash,
  type VisualizationData,
} from '@protspace/utils';
import { decodeParquetBundle } from './utils/bundle';
import { buildIdTable } from '../../utils/id-table';

const BUNDLES = [
  './utils/__fixtures__/v2-sample.parquetbundle',
  './utils/__fixtures__/v3-sample.parquetbundle',
  '../../../../../apps/web/tests/fixtures/data_custom.parquetbundle',
  '../../../../../apps/web/tests/fixtures/phosphatase_eat.parquetbundle',
  '../../../../../apps/web/tests/fixtures/raw_numeric_test.parquetbundle',
  '../../../../../apps/web/tests/fixtures/all_null_column.parquetbundle',
];

function read(path: string): ArrayBuffer {
  const bytes = readFileSync(new URL(path, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

// The worker module wires itself to `self`; this stands in for the worker scope.
const scope = {
  onmessage: null as ((event: { data: unknown }) => Promise<void>) | null,
  postMessage: vi.fn(),
};
vi.stubGlobal('self', scope);
await import('./decode.worker');

describe('decode worker dataset hash', () => {
  it.each(BUNDLES)('equals the main-thread hashes for %s', async (path) => {
    const mainThreadData = (await decodeParquetBundle(read(path))).data;
    const mainThreadHash = generateDatasetHash(mainThreadData);

    scope.postMessage.mockClear();
    await scope.onmessage?.({ data: { type: 'decode-bundle', arrayBuffer: read(path) } });
    const [message, transfer] = scope.postMessage.mock.calls[0];
    // What the main thread receives: the buffers moved, everything else cloned.
    const received = structuredClone(message, { transfer }) as {
      datasetHash: string;
      legacyDatasetHash: string;
      data: VisualizationData;
    };

    expect(received.datasetHash).toBe(mainThreadHash);
    expect(received.legacyDatasetHash).toBe(generateLegacyDatasetHash(mainThreadData));
    // A fresh id array misses the memo, so this hashes the received values again.
    const rehashed = { ...received.data, protein_ids: [...received.data.protein_ids] };
    expect(generateDatasetHash(rehashed)).toBe(mainThreadHash);
  });
});

describe('decode worker id index', () => {
  it('transfers the id index of a v3 bundle, which matches the received ids', async () => {
    scope.postMessage.mockClear();
    const path = './utils/__fixtures__/v3-sample.parquetbundle';
    await scope.onmessage?.({ data: { type: 'decode-bundle', arrayBuffer: read(path) } });
    const [message, transfer] = scope.postMessage.mock.calls[0] as [
      { proteinIdTable: Int32Array; data: VisualizationData },
      Transferable[],
    ];
    const sent = message.proteinIdTable;
    expect(transfer).toContain(sent.buffer);
    const received = structuredClone(message, { transfer });
    // Moved, not copied: the worker's copy is detached.
    expect(sent.byteLength).toBe(0);
    expect(received.proteinIdTable).toEqual(buildIdTable(received.data.protein_ids));
  });
});

describe('decode worker failures', () => {
  it('reports a bundle it cannot decode as refused', async () => {
    scope.postMessage.mockClear();
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
    await scope.onmessage?.({ data: { type: 'decode-bundle', arrayBuffer: garbage } });
    expect(scope.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, rejected: true, error: expect.any(String) }),
      [],
    );
  });
});
