/**
 * A start must not replace the saved list with what the bridge happens to hold.
 *
 * ⚠ THE BUG THIS PINS SILENTLY ERASED A PERSON'S SERVERS. `start()` read the
 * bridge's device record on every boot and committed it to the credential
 * unconditionally, so a record that was empty — a device that never saved, or
 * one whose entry another host sharing the same device id had overwritten —
 * wiped the saved list on the next app update. The record is a seed for a
 * machine with nothing saved, never a replacement for what it holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../src/desktop.mjs';
import { minimalMcpServer } from './mcp-fixture.mjs';

/** A Host stand-in: routes are registered, nothing listens. */
function fakeContext() {
  const routes = [];
  return {
    routes,
    ctx: {
      webServer: { register: (route) => { routes.push(route); return () => {}; } },
      effect: () => () => {},
      inject() {},
    },
  };
}

function stubWebSocket() {
  const instances = [];
  class FakeWebSocket {
    constructor() { this.readyState = 0; this.sent = []; this.listeners = new Map(); instances.push(this); }
    addEventListener(type, handler) { this.listeners.set(type, handler); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.listeners.get('close')?.(); }
  }
  return { FakeWebSocket, instances };
}

async function waitFor(predicate, { timeoutMs = 4000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

/** Drive one of the panel's JSON routes, the way Settings does. */
function jsonRequest(route, path, method, body) {
  return new Promise((resolve) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = {
      url: path, method, headers: { 'content-type': 'application/json' },
      on(event, handler) { if (event === 'data') for (const chunk of chunks) handler(chunk); if (event === 'end') handler(); return req; },
      destroy() {},
    };
    const res = {
      statusCode: 0, body: '',
      writeHead(status) { this.statusCode = status; },
      end(chunk = '') { this.body += chunk; resolve(this); },
    };
    route.handler(req, res);
  });
}



test('a saved list survives a start whose bridge record is empty', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-no-erase-'));
  const previousEnv = { ...process.env };
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  const mcp = await minimalMcpServer(['whoami']);
  const savedIOS = { name: 'ios', label: 'ios', transport: 'http', url: mcp.url, headers: {} };
  // The bridge answers a fresh editor code, then an EMPTY record — the record a
  // device has when another host sharing its device id has overwritten it.
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/dragonbyte/pair/servers') && href.includes('code=')) {
      return { ok: true, json: async () => ({ mcpServers: [] }) };
    }
    return { ok: true, json: async () => ({ code: 'e1' }) };
  };
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [savedIOS],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    // The default edge entry would otherwise dial a real host in this test.
    process.env.DSH_DRAGONBYTE_EDGE_URL = 'off';
    globalThis.WebSocket = FakeWebSocket;

    const { ctx, routes } = fakeContext();
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });
    assert.ok(await waitFor(async () => {
      const status = await jsonRequest(routes[0], '/dragonbyte/status', 'GET');
      return JSON.parse(status.body).status !== 'idle';
    }));

    const file = JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'));
    assert.deepEqual(file.mcpServers.map((spec) => spec.name), ['ios'],
      'an empty bridge record must not replace the saved list');

    const status = JSON.parse((await jsonRequest(routes[0], '/dragonbyte/status', 'GET')).body);
    assert.equal(JSON.parse(status.servers).mcpServers.ios.url, savedIOS.url);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});

test('a credential with no list field is seeded from the bridge record', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-seed-'));
  const previousEnv = { ...process.env };
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  const mcp = await minimalMcpServer(['whoami']);
  const savedIOS = { name: 'ios', label: 'ios', transport: 'http', url: mcp.url, headers: {} };
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/dragonbyte/pair/servers') && href.includes('code=')) {
      // A record that holds both a published server and a leaked default entry.
      return { ok: true, json: async () => ({ mcpServers: [savedIOS, { name: 'edge01', transport: 'http', url: 'https://e/mcp', local: true }] }) };
    }
    return { ok: true, json: async () => ({ code: 'e1' }) };
  };
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    process.env.DSH_DRAGONBYTE_EDGE_URL = 'off';
    globalThis.WebSocket = FakeWebSocket;

    const { ctx } = fakeContext();
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });
    await waitFor(async () => {
      const file = JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'));
      return Array.isArray(file.mcpServers) && file.mcpServers.length > 0;
    });

    const file = JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'));
    assert.deepEqual(file.mcpServers.map((spec) => spec.name), ['ios', 'edge01'],
      'the seed is the bridge record, unchanged');
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});

test('a bridge `servers` frame does not rewrite the credential', async (t) => {
  // ⚠ THE FRAME IS AN ECHO OF WHAT THIS DEVICE ALREADY SAVED. Applying it would
  // copy a stale or foreign record back into memory, and the next token refresh
  // persists memory — the same class of erasure as reading it on start. A save
  // made here goes through `saveServers`; a save made elsewhere reaches this
  // machine as the frame's record only after the next start reads it, and that
  // start must not install it over a list on disk either.
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-frame-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket, instances } = stubWebSocket();
  const mcp = await minimalMcpServer(['whoami']);
  const savedIOS = { name: 'ios', label: 'ios', transport: 'http', url: mcp.url, headers: {} };
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [savedIOS],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    process.env.DSH_DRAGONBYTE_EDGE_URL = 'off';
    globalThis.WebSocket = FakeWebSocket;

    const { ctx, routes } = fakeContext();
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });
    await waitFor(() => instances.find((s) => s.listeners.has('message')));
    assert.ok(instances[0]?.listeners?.get('message'), 'the bridge socket opened');

    instances[0].listeners.get('message')({
      data: JSON.stringify({ v: 1, type: 'servers', servers: [{ name: 'ipa', label: 'ipa', transport: 'http', url: 'http://edge01:8766/mcp', headers: {} }] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const status = JSON.parse((await jsonRequest(routes[0], '/dragonbyte/status', 'GET')).body);
    assert.deepEqual(Object.keys(JSON.parse(status.servers).mcpServers), ['ios'],
      'the frame is not a list edit');
    const file = JSON.parse(await readFile(join(dir, 'credential.json'), 'utf8'));
    assert.deepEqual(file.mcpServers.map((spec) => spec.name), ['ios']);
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});
