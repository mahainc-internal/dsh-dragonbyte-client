import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import { connectServers } from '../src/host.mjs';
import { createServeEndpoint, listTools, loopbackHost, publicToolName, serveLocalMcp, serveOptions, splitToolName } from '../src/serve.mjs';

/** A real readable stream, because the handler reads the body with `on('data')`. */
const POST = (body) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
  method: 'POST',
  url: '/mcp',
  headers: { 'content-type': 'application/json' },
});

/** A response object that records what was written. */
function recorder() {
  const res = {
    status: null, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {}; return this; },
    end(body) { this.body = body ?? ''; return this; },
    destroy() {},
  };
  return res;
}

function connection({ servers = [], local = [], call = async () => ({ content: [{ type: 'text', text: 'ok' }] }) } = {}) {
  return { catalog: () => ({ servers }), localServers: () => local, call };
}

const serverRow = (name, tools) => ({ name, label: name, tools });
const tool = (name) => ({ name, description: '', inputSchema: { type: 'object', properties: {} } });

test('a public tool name carries the server and splits back', () => {
  assert.equal(publicToolName('agent-desktop', 'click'), 'mcp__agent-desktop__click');
  assert.deepEqual(splitToolName('mcp__agent-desktop__click'), { server: 'agent-desktop', tool: 'click' });
  assert.equal(splitToolName('agent-desktop/click'), null);
});

test('the list spans published and local servers, with schemas', () => {
  const tools = listTools(connection({
    servers: [serverRow('ios', [tool('build')])],
    local: [{ name: 'edge01', label: 'edge01', tools: [tool('whoami'), tool('garage_list')] }],
  }));
  assert.deepEqual(tools.map((entry) => entry.name),
    ['mcp__ios__build', 'mcp__edge01__whoami', 'mcp__edge01__garage_list']);
  assert.deepEqual(tools[0].inputSchema, { type: 'object', properties: {} });
});

test('two servers offering the same tool name stay distinct by their prefix', () => {
  // ⚠ THE PREFIX IS WHY THIS IS NOT A COLLISION. Two servers may each expose
  // `run`; the public name carries the server, so both are callable and neither
  // shadows the other. A plain `run` twice would be the collision.
  const tools = listTools(connection({
    servers: [serverRow('a', [tool('run')]), serverRow('b', [tool('run')])],
  }));
  assert.deepEqual(tools.map((entry) => entry.name), ['mcp__a__run', 'mcp__b__run']);
});

test('the same server in both lists is one server, not a collision', () => {
  // ⚠ A PUBLISHED SERVER IS ALSO REGISTERED LOCALLY NOW, so it appears in
  // `catalog` and in `localServers()`. Keying by name makes that one entry; the
  // duplicate guard must not fire on a server merely listed twice.
  const tools = listTools({
    catalog: () => ({ servers: [serverRow('a', [tool('run')])] }),
    localServers: () => [{ name: 'a', tools: [tool('run')] }],
  });
  assert.deepEqual(tools.map((entry) => entry.name), ['mcp__a__run']);
});

test('initialize, tools/list and a call answer over one POST each', async () => {
  const calls = [];
  const endpoint = createServeEndpoint({ connection: connection({
    servers: [serverRow('ios', [tool('build')])],
    call: async (server, name, args) => { calls.push([server, name, args]); return { content: [{ type: 'text', text: 'built' }] }; },
  }) });
  const handle = endpoint.handle;

  let res = recorder();
  await handle(POST({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), res);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).result.serverInfo.name, 'dsh-dragonbyte-host');
  // ⚠ THE FLAG AND THE GET ROUTE ARE ONE DECISION: a client told `true` opens a
  // stream, so an endpoint that refused GET would make it reconnect forever.
  assert.equal(JSON.parse(res.body).result.capabilities.tools.listChanged, true);

  res = recorder();
  await handle(POST({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), res);
  assert.deepEqual(JSON.parse(res.body).result.tools.map((entry) => entry.name), ['mcp__ios__build']);

  res = recorder();
  await handle(POST({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp__ios__build', arguments: { scheme: 'App' } } }), res);
  assert.equal(JSON.parse(res.body).result.content[0].text, 'built');
  assert.deepEqual(calls, [['ios', 'build', { scheme: 'App' }]]);
});

test('a notification gets no body and no error', async () => {
  const { handle } = createServeEndpoint({ connection: connection() });
  const res = recorder();
  await handle(POST({ jsonrpc: '2.0', method: 'notifications/initialized' }), res);
  assert.equal(res.status, 202);
  assert.equal(res.body, '');
});

test('an unknown tool or method is a JSON-RPC error, not a crash', async () => {
  const { handle } = createServeEndpoint({ connection: connection() });
  let res = recorder();
  await handle(POST({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }), res);
  assert.equal(JSON.parse(res.body).error.code, -32602);
  res = recorder();
  await handle(POST({ jsonrpc: '2.0', id: 2, method: 'resources/list' }), res);
  assert.equal(JSON.parse(res.body).error.code, -32601);
});

test('a GET without an SSE accept is refused rather than held open', async () => {
  const { handle } = createServeEndpoint({ connection: connection() });
  const res = recorder();
  handle({ method: 'GET', url: '/mcp', headers: {} }, res);
  assert.equal(res.status, 405);
  assert.match(res.headers.allow, /text\/event-stream/);
});

test('DELETE is refused: this endpoint has no session', async () => {
  const { handle } = createServeEndpoint({ connection: connection() });
  const res = recorder();
  handle({ method: 'DELETE', url: '/mcp', headers: {} }, res);
  assert.equal(res.status, 405);
});

test('a bind address that is not loopback is refused by name', () => {
  assert.equal(loopbackHost(''), '127.0.0.1');
  assert.equal(loopbackHost('localhost'), 'localhost');
  assert.equal(loopbackHost('::1'), '::1');
  assert.equal(loopbackHost('127.0.0.5'), '127.0.0.5');
  assert.throws(() => loopbackHost('0.0.0.0'), /not a loopback address/);
  assert.throws(() => loopbackHost('100.83.249.72'), /not a loopback address/);
});

test('a malformed port is refused, not defaulted', () => {
  assert.deepEqual(serveOptions({}).port, 3505);
  assert.equal(serveOptions({ DSH_DRAGONBYTE_SERVE_PORT: '4000' }).port, 4000);
  assert.throws(() => serveOptions({ DSH_DRAGONBYTE_SERVE_PORT: 'eighty' }), /not a port/);
});

test('a held stream gets one list_changed per real change, and none for a no-op', async () => {
  let tools = [tool('build')];
  const { handle, notifyIfChanged } = createServeEndpoint({
    connection: { catalog: () => ({ servers: [serverRow('ios', tools)] }), localServers: () => [], call: async () => ({ content: [] }) },
  });
  const chunks = [];
  const res = {
    status: null, headers: {},
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {}; return this; },
    write(chunk) { chunks.push(chunk); return true; },
    end() {}, on() {}, destroy() {},
  };
  let dropped = null;
  const req = { method: 'GET', url: '/mcp', headers: { accept: 'text/event-stream' },
    on(event, fn) { if (event === 'close') dropped = fn; } };
  handle(req, res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/event-stream/);

  notifyIfChanged();
  assert.equal(chunks.filter((text) => text.includes('list_changed')).length, 0, 'the current list is the baseline');

  tools = [tool('build'), tool('deploy')];
  notifyIfChanged();
  assert.equal(chunks.filter((text) => text.includes('list_changed')).length, 1);
  notifyIfChanged();
  assert.equal(chunks.filter((text) => text.includes('list_changed')).length, 1, 'the same list is not news twice');

  dropped?.();
});

test('a local server that relists an unchanged set raises nothing', async () => {
  // ⚠ THIS IS THE LOCAL ROW BUG, DRIVEN DIRECTLY. `relist` used to compare a
  // local server's list against `published`, which never holds one, so the row
  // was undefined on every pass and each relist looked like a change: an
  // announcement every 30 seconds for a tool list that never moved.
  let listed = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    if (body?.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } })}\n\n`);
      return;
    }
    if (body?.method === 'tools/list') {
      listed += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id,
        result: { tools: [{ name: 'only', inputSchema: { type: 'object' } }] } })}\n\n`);
      return;
    }
    res.writeHead(202).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const changes = [];
    const catalog = await connectServers(
      [{ name: 'local-edge', transport: 'http', url: `http://127.0.0.1:${port}/mcp`, local: true }],
      { log: () => {}, relistMs: 5_000 },
    );
    catalog.onLocalChange(() => changes.push(Date.now()));
    await new Promise((resolve) => setTimeout(resolve, 5_300));
    assert.ok(listed >= 2, `the relist timer ran (${listed} listings)`);
    assert.equal(changes.length, 0, 'an unchanged local tool list must not announce a change');
    await catalog.close();
  } finally { server.close(); }
});


test('the listener answers tools/list and health on a real socket', async () => {
  const { server, close } = await serveLocalMcp({
    connection: connection({ servers: [serverRow('ios', [tool('build')])] }),
    env: { DSH_DRAGONBYTE_SERVE_PORT: '0', DSH_DRAGONBYTE_SERVE_HOST: '127.0.0.1' },
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.deepEqual(health, { ok: true, tools: 1 });

    const listed = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })).json();
    assert.deepEqual(listed.result.tools.map((entry) => entry.name), ['mcp__ios__build']);

    const wrongPath = await fetch(`${base}/elsewhere`, { method: 'POST', body: '{}' });
    assert.equal(wrongPath.status, 404);
  } finally { await close(); }
});
