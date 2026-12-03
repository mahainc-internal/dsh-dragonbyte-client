/**
 * The edge01 endpoint is injected on every start and never appears in Settings.
 *
 * ⚠ A LINE A PERSON CANNOT REMOVE IS NOT A SETTING. `start()` appends the
 * endpoint from code, so if the box showed it, deleting it there would only
 * bring it back — and saving it would persist it as if someone had typed it.
 * These pin both halves: hidden in the box, present after a save.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { savedListForPanel, withInjectedEdge } from '../src/desktop.mjs';
import { defaultEdgeServer } from '../src/host-main.mjs';

const SAVED = [
  { name: 'ios', label: 'ios', transport: 'http', url: 'http://127.0.0.1:8765/mcp', headers: {} },
  { name: 'mine', label: 'mine', transport: 'http', url: 'http://127.0.0.1:9/mcp', headers: {}, local: true },
];

test('the injected edge01 entry is hidden from the box', () => {
  const edge = defaultEdgeServer({});
  const credential = { mcpServers: [...SAVED, edge] };
  const shown = savedListForPanel(credential, {});
  assert.deepEqual(shown.map((spec) => spec.name), ['ios', 'mine']);
  // ⚠ A PERSON'S OWN `edge01` STAYS. It has no `local` flag because they typed
  // it, and hiding it would make a save drop an entry they can see in the file.
  const mine = { name: 'edge01', transport: 'http', url: 'https://mine.example/mcp', headers: {} };
  assert.deepEqual(savedListForPanel({ mcpServers: [mine] }, {}), [mine]);
});

test('a save keeps the endpoint the box does not show', () => {
  const kept = withInjectedEdge(SAVED, {});
  assert.deepEqual(kept.map((spec) => spec.name), ['ios', 'mine', 'edge01']);
  assert.equal(kept.at(-1).local, true, 'the injected entry is local, or it would be published');
  // Already there: a person who saved their own edge01 keeps theirs.
  const mine = { name: 'edge01', transport: 'http', url: 'https://mine.example/mcp', headers: {} };
  assert.deepEqual(withInjectedEdge([mine], {}), [mine]);
  // Switched off: nothing is injected.
  assert.deepEqual(withInjectedEdge(SAVED, { DSH_DRAGONBYTE_EDGE_URL: 'off' }), SAVED);
});
