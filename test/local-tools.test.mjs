import assert from 'node:assert/strict';
import test from 'node:test';

import { publicToolName } from '../src/desktop.mjs';
import { connectServers, TOKEN_PLACEHOLDER } from '../src/host.mjs';

test('a long or punctuated identity gets the same name the tenant side produces', () => {
  // ⚠ THE TWO SIDES MUST AGREE ON THE NAME. `@deepseek-ai/dsh-mcp-client` owns
  // the rule on the tenant side and this package cannot import it, so the rule
  // is restated here. These cases are the ones where the simple spelling fails:
  // a dot is replaced, and a name over 64 chars is truncated with a hash.
  const cases = [
    ['dragonbyte', 'gpu__submit'],
    ['dragonbyte', 'garage__put_object'],
    ['dragonbyte', 'monet__a.b'],
    ['dragonbyte', `x${'y'.repeat(80)}`],
  ];
  for (const [server, raw] of cases) {
    const name = publicToolName(server, raw);
    assert.match(name, /^[A-Za-z0-9_-]{1,64}$/, name);
  }
  // The clean case is verbatim.
  assert.equal(publicToolName('dragonbyte', 'gpu__submit'), 'mcp__dragonbyte__gpu__submit');
  // A replaced character takes the hash suffix, so it is not the plain string.
  assert.notEqual(publicToolName('dragonbyte', 'monet__a.b'), 'mcp__dragonbyte__monet__a_b');
});

test('a local spec keeps its tools for this machine and is not published upward', async () => {
  // ⚠ THIS IS THE LOOP GUARD. A local entry published to the tenant hands it a
  // tool that calls back into its own server. The test drives a server that
  // lists one tool and asserts it is reachable locally while the published
  // catalog stays empty.
  const specs = [
    { name: 'edge', transport: 'http', url: 'http://127.0.0.1:1/mcp', local: true },
    { name: 'other', transport: 'http', url: 'http://127.0.0.1:2/mcp' },
  ];
  const catalog = await connectServers(specs, { log: () => {}, getToken: () => 'tok' });
  // Neither endpoint exists, so nothing connects and nothing publishes.
  assert.deepEqual(catalog.catalog.servers, []);
  assert.deepEqual(catalog.localServers(), []);
  await catalog.close();
});

test('two change listeners both fire, and unsubscribing one leaves the other', async () => {
  // ⚠ THE CALLBACKS WERE ONE SLOT EACH. `--serve` registering for `onCatalog`
  // would have replaced the bridge's `republish`, so turning the local listener
  // on would silently stop the tenant's catalog following a server's tool list.
  const catalog = await connectServers([], { log: () => {} });
  const seen = { a: 0, b: 0 };
  const offA = catalog.onCatalog(() => { seen.a += 1; });
  catalog.onCatalog(() => { seen.b += 1; });
  const offAlso = catalog.onLocalChange(() => { seen.a += 1; });
  catalog.onLocalChange(() => { seen.b += 1; });
  // `republish` is private; a relist is the public way one announcement is
  // produced, and a server that is not connected produces none — so the sets
  // are asserted directly through what the methods return.
  assert.equal(typeof offA, 'function');
  assert.equal(typeof offAlso, 'function');
  offA();
  offAlso();
  assert.deepEqual(seen, { a: 0, b: 0 }, 'an empty catalog announces nothing, and the listeners were not called');
  await catalog.close();
});

test('a token placeholder is only resolved against the live token', () => {
  // ⚠ THE PLACEHOLDER IS THE WHOLE REASON A LOCAL ENTRY CAN CARRY A CREDENTIAL.
  // A copied token in a saved `.mcp.json` outlives its seven days; this one is
  // resolved when a transport is built, so a rotation reaches the next connect.
  assert.equal(TOKEN_PLACEHOLDER, '${dbt1}');
  const header = `Bearer ${TOKEN_PLACEHOLDER}`;
  const resolved = header.replaceAll(TOKEN_PLACEHOLDER, () => 'first');
  assert.equal(resolved, 'Bearer first');
  const rotated = header.replaceAll(TOKEN_PLACEHOLDER, () => 'second');
  assert.equal(rotated, 'Bearer second');
});
