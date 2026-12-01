import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { main } from '../src/host-main.mjs';

/**
 * A minimal MCP server over Streamable HTTP: one tool, and it answers the three
 * requests a host makes on start.
 */
function mcpServer() {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const send = (value) => res.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
    if (body?.method === 'initialize') {
      res.setHeader('mcp-session-id', 'boot-session');
      return send({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    }
    if (body?.method === 'tools/list') {
      return send({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'only', inputSchema: { type: 'object' } }] } });
    }
    res.writeHead(202).end();
  });
  return server;
}

test('main with --serve boots the listener and serves the machine tools', async () => {
  // ⚠ THIS IS THE BOOT PATH, NOT THE `--help` PATH. `--help` returns before the
  // line that referenced `onLocalChange`, so a syntax check and every unit test
  // passed while the process crashed on start — measured 2026-12-01.
  const mcp = mcpServer();
  await new Promise((resolve) => mcp.listen(0, '127.0.0.1', resolve));
  const { port: mcpPort } = mcp.address();
  const config = mkdtempSync(join(tmpdir(), 'dbt-boot-'));
  const file = join(config, 'credential.json');
  writeFileSync(file, JSON.stringify({ token: 'not-used-by-this-test', refreshToken: '', expiresAt: 0, tenantId: '' }));
  const servePort = await freePort();
  // A bridge URL nothing listens on: the bridge retries, and that is fine —
  // this asserts the local listener, which does not need it.
  const session = await main(['--bridge', 'ws://127.0.0.1:9/never', '--mcp', mcpFile(mcpPort), '--serve'],
    { DSH_DRAGONBYTE_CONFIG_DIR: config, DSH_DRAGONBYTE_SERVE_PORT: String(servePort), DSH_DRAGONBYTE_SERVE_HOST: '127.0.0.1' },
    { readFile: async () => readFileSync(file, 'utf8'), writeFile: async () => {} });
  try {
    const health = await (await fetch(`http://127.0.0.1:${servePort}/healthz`)).json();
    assert.deepEqual(health, { ok: true, tools: 1 });
  } finally {
    await session.stop();
    mcp.close();
  }
});

function mcpFile(port) {
  const dir = mkdtempSync(join(tmpdir(), 'dbt-boot-mcp-'));
  const file = join(dir, 'mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { pub: { url: `http://127.0.0.1:${port}/mcp` } } }));
  return file;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
