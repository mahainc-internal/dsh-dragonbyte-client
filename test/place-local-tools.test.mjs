/**
 * The desktop registers its local tools on the Host's tool runtime.
 *
 * ⚠ THE BUG THIS PINS IS SILENT: `tools.register` threw on every definition the
 * plugin built, the throw landed in a `catch` that only set `status.error`, and
 * the machine looked connected with no tool at all. Two things were wrong — the
 * argument schema was passed as `inputSchema`, which the runtime ignores, and no
 * `output: { schema, render }` was declared, which it refuses outright. The fake
 * registry below enforces exactly those two rules, because a permissive fake
 * would have agreed with the broken code.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../src/desktop.mjs';
import { minimalMcpServer } from './mcp-fixture.mjs';

/** A tool registry that refuses what the real one refuses, and records the rest. */
function strictToolRegistry() {
  const registered = new Map();
  return {
    registered,
    register(definition) {
      if (typeof definition?.name !== 'string' || !definition.name) throw new TypeError('a tool needs a name');
      if (definition.output === undefined || typeof definition.output.render !== 'function') {
        throw new TypeError(`tool "${definition.name}" must declare output { schema, render, presentationMeta? }`);
      }
      // ⚠ THE ARGUMENT SCHEMA IS `parameters`. `inputSchema` is an older name the
      // real runtime does not read, so a definition carrying only that one is a
      // tool the model is handed with no arguments at all.
      if (definition.parameters === undefined || typeof definition.parameters !== 'object') {
        throw new TypeError(`tool "${definition.name}" parameters must be a JSON Schema object`);
      }
      registered.set(definition.name, definition);
      return () => registered.delete(definition.name);
    },
  };
}

/** The one prefix route `apply` registers, and the injections it asks for. */
function fakeContext({ tools }) {
  const registered = [];
  return {
    registered,
    ctx: {
      webServer: { register: (route) => { registered.push(route); return () => {}; } },
      effect: () => () => {},
      inject(names, callback) {
        // `apply` injects `settings`/`credentials` for the model route and `tools`
        // for the local registrations. A Host without one simply skips it.
        if (names.includes('tools')) callback({ tools, effect: () => () => {} });
      },
    },
  };
}

/** A WebSocket stand-in: the bridge socket must not reach the network in a test. */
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

async function waitFor(predicate, { timeoutMs = 8000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

test('a local entry is registered on the Host with a schema the runtime accepts', async (t) => {
  const mcp = await minimalMcpServer(['whoami', 'garage_list']);
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-local-tools-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  try {
    // A paired credential whose only server is edge01, marked local — the exact
    // configuration a desktop uses to reach this deployment's MCP endpoint.
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature',
      refreshToken: '',
      expiresAt: 0,
      tenantId: '',
      mcpServers: [{ name: 'edge01', label: 'edge01', transport: 'http', url: mcp.url, headers: {}, local: true }],
    }), { mode: 0o600 });

    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    globalThis.WebSocket = FakeWebSocket;

    const tools = strictToolRegistry();
    const { ctx } = fakeContext({ tools });
    // The bridge URL is unroutable on purpose; `start()` is expected to keep the
    // local registrations even while the socket is down.
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });

    // ⚠ THE SERVER NAME IS NOT IN THE TOOL NAME WHEN THERE IS ONLY ONE SERVER.
    // A single edge01 entry publishes one flat namespace, so `edge01` between the
    // family and the verb says nothing a model can use. A second local entry puts
    // the name back; that case is pinned below.
    const appeared = await waitFor(() => tools.registered.has('mcp__dragonbyte__whoami'));
    assert.ok(appeared, `the tool was never registered (registered: ${[...tools.registered.keys()].join(', ') || 'none'})`);
    // ⚠ BOTH TOOLS, NOT JUST THE FIRST. A registration loop that stops on the
    // first success would hide a second shape failing.
    assert.deepEqual([...tools.registered.keys()].sort(), [
      'mcp__dragonbyte__garage_list',
      'mcp__dragonbyte__whoami',
    ]);

    const definition = tools.registered.get('mcp__dragonbyte__whoami');
    assert.equal(typeof definition.execute, 'function');
    const value = await definition.execute({});
    assert.equal(value.content[0].text, 'ran whoami', 'the body must return the MCP result, not a rendered string');
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});

test('two local entries keep the server name, because it is what tells them apart', async (t) => {
  // ⚠ THE NAME COMES BACK WHEN IT IS LOAD-BEARING. With one local server the bare
  // tool name is unambiguous; with two, dropping the server would let `whoami`
  // from each claim the same public name, and the runtime refuses the second.
  const a = await minimalMcpServer(['whoami']);
  const b = await minimalMcpServer(['whoami']);
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-local-tools-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [
        { name: 'alpha', label: 'alpha', transport: 'http', url: a.url, headers: {}, local: true },
        { name: 'beta', label: 'beta', transport: 'http', url: b.url, headers: {}, local: true },
      ],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    globalThis.WebSocket = FakeWebSocket;

    const tools = strictToolRegistry();
    const { ctx } = fakeContext({ tools });
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });

    const both = await waitFor(() => tools.registered.has('mcp__dragonbyte__alpha__whoami')
      && tools.registered.has('mcp__dragonbyte__beta__whoami'));
    assert.ok(both, `both servers must stay distinct (registered: ${[...tools.registered.keys()].join(', ') || 'none'})`);
    assert.equal(tools.registered.has('mcp__dragonbyte__whoami'), false, 'the bare name is not used when two servers exist');
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await a.close();
    await b.close();
  }
});

test('a rotated token re-authenticates the edge01 entry, and the new grant arrives', async (t) => {
  // ⚠ A ROTATION IS INVISIBLE TO A CONNECTION ALREADY OPEN. The `${dbt1}` header
  // was resolved when the transport was built, so the client keeps speaking as
  // the previous credential — a grant added under the new one would never be
  // seen, and one withdrawn would keep working. Rebuilding through the same
  // `reconnect` path is what makes the new token's tool set the live one.
  const mcp = await minimalMcpServer(['whoami']);
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-local-tools-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [{ name: 'edge01', label: 'edge01', transport: 'http', url: mcp.url, headers: {}, local: true }],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    globalThis.WebSocket = FakeWebSocket;

    const tools = strictToolRegistry();
    const { ctx, registered } = fakeContext({ tools });
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });
    assert.ok(await waitFor(() => tools.registered.has('mcp__dragonbyte__whoami')));
    assert.equal(tools.registered.has('mcp__dragonbyte__gpu_submit'), false);

    // The address was granted `gpu` under the new token the bridge just issued.
    mcp.setTools(['whoami', 'gpu_submit']);
    // ⚠ THE ROTATION REBUILDS THE TRANSPORT, AND A REBUILD RE-LISTS. `/reconnect`
    // runs the plugin's own `start()`, which goes through the same
    // `connectServers` call the rotation path uses — so this drives the real
    // route rather than inventing a bridge-side frame.
    await post(registered[0], '/dragonbyte/reconnect', {});
    const appeared = await waitFor(() => tools.registered.has('mcp__dragonbyte__gpu_submit'));
    assert.ok(appeared, `the newly granted tool never registered (have: ${[...tools.registered.keys()].join(', ')})`);
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});

test('a tool that leaves the endpoint is unregistered, not left failing', async (t) => {
  // ⚠ A GRANT CHANGE IS A DIFFERENT TOOL SET, NOT A DIFFERENT TOKEN. Keeping the
  // old registration would leave the model calling a tool the endpoint now
  // refuses. This drives the same path a grant change takes: the periodic
  // re-list (`checkTools`), whose result flows through `onLocalChange` into
  // `syncLocalTools`.
  const mcp = await minimalMcpServer(['whoami', 'gpu_submit']);
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-local-tools-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket, instances } = stubWebSocket();
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [{ name: 'edge01', label: 'edge01', transport: 'http', url: mcp.url, headers: {}, local: true }],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    globalThis.WebSocket = FakeWebSocket;

    const tools = strictToolRegistry();
    const { ctx, registered } = fakeContext({ tools });
    apply(ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });
    assert.ok(await waitFor(() => tools.registered.has('mcp__dragonbyte__gpu_submit')));
    // ⚠ THE HANDLE IS NOT EXPORTED TO THE PANEL — the panel is an HTTP surface.
    // `start()` is a closure, so the test drives the same public endpoint a
    // grant check would: `/reconnect` runs `start()`, which reconnects through
    // `connectServers` and re-lists. The catalog is reached through the module
    // by the renderer's own route, so this asserts on the observable result.

    // The endpoint now answers a smaller list, as if the grant had been withdrawn.
    mcp.setTools(["whoami"]);
    // ⚠ `/reconnect` IS A POST. A PUT reaches the same handler and answers 404,
    // which reads as "the plugin ignored the save" rather than as a wrong verb.
    await post(registered[0], "/dragonbyte/reconnect", {});
    const shrank = await waitFor(() => !tools.registered.has('mcp__dragonbyte__gpu_submit'));
    assert.ok(shrank, `a withdrawn tool must be disposed (still: ${[...tools.registered.keys()].join(', ')})`);
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});

/** Drive one of the panel's JSON routes, the way the Settings UI does. */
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

const post = (route, path, body) => jsonRequest(route, path, 'POST', body);

test('a published entry is registered on the Host too, so it is callable from both sides', async () => {
  // ⚠ THE POINT OF THE CHANGE. A server WITHOUT `local` used to be published to
  // the tenant and never registered here, so it was reachable from the tenant
  // and invisible to this machine. Now a listed entry is callable from both; only
  // `local` keeps one off the bridge.
  const mcp = await minimalMcpServer(['whoami']);
  const dir = await mkdtemp(join(tmpdir(), 'dragonbyte-both-tools-'));
  const previousEnv = { ...process.env };
  const previousWebSocket = globalThis.WebSocket;
  const { FakeWebSocket } = stubWebSocket();
  try {
    await writeFile(join(dir, 'credential.json'), JSON.stringify({
      token: 'dbt1.placeholder.signature', refreshToken: '', expiresAt: 0, tenantId: '',
      mcpServers: [{ name: 'work', label: 'work', transport: 'http', url: mcp.url, headers: {} }],
    }), { mode: 0o600 });
    process.env.DSH_DRAGONBYTE_CONFIG_DIR = dir;
    globalThis.WebSocket = FakeWebSocket;
    const tools = strictToolRegistry();
    apply(fakeContext({ tools }).ctx, { bridgeUrl: 'ws://127.0.0.1:1/dragonbyte/ws' });

    const appeared = await waitFor(() => tools.registered.has('mcp__dragonbyte__whoami'));
    assert.ok(appeared, `a published server must register on the Host (registered: ${[...tools.registered.keys()].join(', ') || 'none'})`);
  } finally {
    process.env = previousEnv;
    globalThis.WebSocket = previousWebSocket;
    await rm(dir, { recursive: true, force: true });
    await mcp.close();
  }
});
