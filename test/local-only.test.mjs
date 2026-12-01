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
import http from 'node:http';
import test from 'node:test';

import { connectServers } from '../src/host.mjs';

/** The smallest server a `StreamableHTTPClientTransport` will finish a handshake with. */
async function minimalMcpServer() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const reply = (result) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session', 'content-length': String(Buffer.byteLength(body)) });
      res.end(body);
    };
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (message.method === 'tools/list') return reply({ tools: [{ name: 'whoami', description: 'who', inputSchema: { type: 'object' } }] });
    if (message.method === 'tools/call') return reply({ content: [{ type: 'text', text: 'ok' }] });
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

test('a local entry connects, publishes nothing, and is the reason to dial', async () => {
  const { server, url } = await minimalMcpServer();
  try {
    const catalog = await connectServers(
      [{ name: 'edge', transport: 'http', url, local: true }],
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
  } finally { server.close(); }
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
