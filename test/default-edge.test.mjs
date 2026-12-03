/**
 * The edge01 endpoint is a default entry, and the defaults have to stay honest.
 *
 * ⚠ THE THREE THINGS THAT GO WRONG SILENTLY: the entry is published instead of
 * kept local (a loop), its bearer is a copied token instead of the placeholder
 * (a credential that dies after seven days), and it replaces a saved list
 * instead of sitting beside it (the person's servers vanish). Each is one
 * assertion below.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultEdgeServer, withDefaultEdge, DEFAULT_EDGE_URL } from '../src/host-main.mjs';
import { TOKEN_PLACEHOLDER } from '../src/host.mjs';

test('the default entry is local, on edge01, and carries the placeholder', () => {
  const entry = defaultEdgeServer({});
  assert.equal(entry.name, 'edge01');
  assert.equal(entry.transport, 'http');
  assert.equal(entry.url, DEFAULT_EDGE_URL);
  // ⚠ LOCAL, OR A TENANT GETS A TOOL THAT CALLS BACK INTO THE SERVER THAT SERVED
  // IT. This is the one field the whole direction depends on.
  assert.equal(entry.local, true);
  // ⚠ THE PLACEHOLDER, NOT A TOKEN. A resolved copy here is a seven-day secret
  // baked into a spec.
  assert.equal(entry.headers.Authorization, `Bearer ${TOKEN_PLACEHOLDER}`);
  assert.doesNotMatch(JSON.stringify(entry), /dbt1\./);
});

test('the entry is switched off by name, and a bad URL is refused rather than defaulted', () => {
  for (const off of ['', 'off', 'none', 'false', '0']) {
    assert.equal(defaultEdgeServer({ DSH_DRAGONBYTE_EDGE_URL: off }), null, off);
  }
  // A set-but-malformed value fails by name: a silent fallback to edge01 would
  // reach a deployment the operator believes they pointed elsewhere.
  assert.throws(() => defaultEdgeServer({ DSH_DRAGONBYTE_EDGE_URL: 'edge01.snapai.app' }), /must be an http\(s\) URL/);
  assert.equal(defaultEdgeServer({ DSH_DRAGONBYTE_EDGE_URL: 'http://127.0.0.1:9999/mcp' }).url, 'http://127.0.0.1:9999/mcp');
});

test('a saved list keeps its entries and gains edge01; the saved one wins by name', () => {
  const saved = [{ name: 'ios', transport: 'http', url: 'http://127.0.0.1:8765/mcp' }];
  const merged = withDefaultEdge(saved, {});
  assert.deepEqual(merged.map((spec) => spec.name), ['ios', 'edge01']);
  assert.equal(merged[0], saved[0], 'the saved entry is passed through, not rebuilt');
  assert.equal(saved.length, 1, 'the saved list is not mutated');

  // ⚠ A PERSON WHO ALREADY SAVED AN `edge01` ENTRY MEANT THEIRS. Adding a second
  // one would collide on the name, and the wire refuses a duplicate server.
  const mine = [{ name: 'edge01', transport: 'http', url: 'https://mine.example/mcp' }];
  assert.deepEqual(withDefaultEdge(mine, {}), mine);

  // Switched off: the saved list is returned untouched.
  const off = withDefaultEdge(saved, { DSH_DRAGONBYTE_EDGE_URL: 'off' });
  assert.deepEqual(off, saved);

  // Nothing saved still yields the default when it is on.
  assert.deepEqual(withDefaultEdge(null, {}).map((spec) => spec.name), ['edge01']);
});
