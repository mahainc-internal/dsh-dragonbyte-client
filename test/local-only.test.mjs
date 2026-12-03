/**
 * A machine whose only entries are `local`.
 *
 * ⚠ THIS IS THE DESKTOP WHOSE TOOLS ALL LIVE ON edge01. Its published catalog
 * is empty by design, and `start()` used to read any empty catalog as "no
 * servers" and stop before dialing — so the machine's tools existed but the
 * machine never appeared in the tenant's device list and its token was never
 * renewed. The rule is now: dial when there is anything to serve, in either
 * direction.
 *
 * The check runs against a real Streamable-HTTP MCP server so it exercises the
 * same path a desktop takes, not a stub of `connectServers`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { connectServers } from '../src/host.mjs';
import { minimalMcpServer } from './mcp-fixture.mjs';

test('a local entry connects, publishes nothing, and is the reason to dial', async () => {
  const mcp = await minimalMcpServer();
  try {
    const catalog = await connectServers(
      [{ name: 'edge', transport: 'http', url: mcp.url, local: true }],
      { log: () => {}, getToken: () => 'tok' },
    );
    try {
      // Nothing goes up the bridge...
      assert.deepEqual(catalog.catalog.servers, []);
      // ...but the machine has something to serve, which is the predicate
      // `start()` reads to decide whether to open the socket at all.
      const local = catalog.localServers();
      assert.deepEqual(local.map((entry) => ({ name: entry.name, tools: entry.tools.map((tool) => tool.name) })),
        [{ name: 'edge', tools: ['whoami'] }]);
    } finally { await catalog.close(); }
  } finally { await mcp.close(); }
});

test('a catalog with nothing at all still reports nothing, both ways', async () => {
  // The other side of the predicate: a machine with no reachable entry must
  // still stop and say "no servers" rather than dial a bridge it cannot serve.
  const catalog = await connectServers(
    [{ name: 'edge', transport: 'http', url: 'http://127.0.0.1:1/mcp', local: true }],
    { log: () => {}, getToken: () => 'tok' },
  );
  try {
    assert.deepEqual(catalog.catalog.servers, []);
    assert.deepEqual(catalog.localServers(), []);
  } finally { await catalog.close(); }
});
