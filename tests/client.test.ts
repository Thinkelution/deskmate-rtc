import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBoardEvent,
  decodeBoardEvent,
  canvasBoard,
  Classroom,
} from '../packages/client/src/index.js';
test('board events roundtrip without assuming a board type', () => {
  for (const board of ['chess', 'canvas', 'music']) {
    const event = { board, type: 'operation', payload: { move: 'e2e4' } };
    assert.deepEqual(decodeBoardEvent(encodeBoardEvent(event)), event);
  }
});
test('malformed and oversized data packets are rejected', () => {
  assert.equal(decodeBoardEvent(new TextEncoder().encode('{broken')), undefined);
  assert.equal(decodeBoardEvent(new TextEncoder().encode('{"board":1}')), undefined);
  assert.equal(decodeBoardEvent(new Uint8Array(12_001)), undefined);
  assert.throws(
    () => encodeBoardEvent({ board: 'canvas', type: 'draw', payload: 'x'.repeat(13_000) }),
    /12 KB/,
  );
  assert.throws(() => encodeBoardEvent({ board: '', type: 'draw', payload: null }));
});
test('canvas adapter validates frame rate before capture', () => {
  assert.throws(() => canvasBoard({} as HTMLCanvasElement, 'canvas', 120));
});
test('unauthorized board publishing never acquires media', async () => {
  const client = new Classroom();
  let captured = false;
  await assert.rejects(
    client.publishBoard({
      id: 'test',
      capture: () => {
        captured = true;
        return {} as MediaStream;
      },
    }),
    /Only the tutor/,
  );
  assert.equal(captured, false);
});
