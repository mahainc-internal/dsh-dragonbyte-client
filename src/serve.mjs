// Serve this machine's MCP servers to any MCP client over Streamable HTTP.
//
// ⚠ THIS IS THE PERSON'S OWN DOOR, NOT A TENANT'S. `connectServers` already
// holds a live client per server for the bridge; this exposes the same clients
// on a local HTTP listener so a second agent — a CLI, an editor, another DSH —
// can call them without a pairing, a token or the bridge. Nothing here publishes
// to a tenant and nothing here needs the bridge to be up.
//
// ⚠ LOOPBACK ONLY, AND THERE IS NO TOKEN CHECK BECAUSE THERE IS NO REMOTE
// CALLER. The bind address *is* the access boundary. A host setting that is not
// a loopback address is refused rather than honoured: a `0.0.0.0` here would put
// every one of this machine's MCP servers — including `create_issue`,
// `agent-desktop` and anything holding a credential — on the LAN with no
// authentication at all.
//
// ⚠ ONE PROCESS, ONE LISTENER, THE SAME SESSION OBJECTS. Tool calls are
// forwarded to the `clients` the bridge already connected, so a server that
// disconnected and reconnected is the same live one here; a second set of
// connections would double-spawn every stdio server.

import { createServer } from 'node:http';
import { isIPv6 } from 'node:net';

// ⚠ A Mid-Held Stream Is Kept Alive With A Comment, Never A Call. An SSE client
// treats any event as an event; a proxy treats silence as a dead connection.
// The comment resets both timers without a `message` the client would parse.
const SSE_KEEPALIVE_MS = 25_000;

export const PROTOCOL_VERSION = '2025-06-18';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const json = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body is too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null); }
      catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/** `mcp__<server>__<tool>` — the same public shape the edge01 endpoint uses. */
export function publicToolName(server, tool) {
  return `mcp__${server}__${tool}`;
}

/**
 * The tool list, flattened across every connected server.
 *
 * ⚠ A SERVER IS NAMED IN THE TOOL, NOT IN A NAMESPACE. MCP has one flat tool
 * namespace per server, so two servers exposing `read` must not collide. The
 * prefix is the server name the config gave, which is what a caller already
 * sees in its own `.mcp.json`.
 */
export function listTools({ localServers = () => [], catalog = () => ({ servers: [] }) } = {}) {
  // ⚠ THE PUBLISHED LIST AND THE LOCAL LIST OVERLAP NOW. A server published to
  // the tenant is also registered on this machine, so `localServers()` returns it
  // too — iterating both would offer every published tool twice and trip the
  // duplicate guard below. One pass over the union, keyed by name, is the fix.
  const byName = new Map();
  for (const server of catalog().servers || []) byName.set(server.name, server);
  for (const server of localServers() || []) byName.set(server.name, server);
  const tools = [];
  for (const server of byName.values()) {
    for (const tool of server.tools || []) {
      tools.push({ ...tool, name: publicToolName(server.name, tool.rawName ?? tool.name), server: server.name, rawName: tool.rawName ?? tool.name });
    }
  }
  const seen = new Set();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`tool ${tool.name} is offered by two servers`);
    seen.add(tool.name);
  }
  return tools;
}

/** Split a public tool name back into what `call(server, tool, args)` needs. */
export function splitToolName(name) {
  const match = /^mcp__([a-z][a-z0-9-]{0,31})__(.+)$/.exec(String(name || ''));
  return match ? { server: match[1], tool: match[2] } : null;
}

/**
 * One MCP endpoint over HTTP.
 *
 * `connection` is what `connectServers` returned: `catalog`, `localServers` and
 * `call`. They are read per request, so a server that reconnected or relisted
 * since the listener started is answered from its current tool set.
 */
export function createServeEndpoint({ connection, log = () => {} } = {}) {
  if (!connection || typeof connection.call !== 'function') throw new Error('the serve endpoint needs a connection from connectServers');

  /**
   * Every open `GET /mcp` stream, and the snapshot of the tool list each was
   * told about.
   *
   * ⚠ THE STREAM IS THE POINT OF THIS LISTENER HAVING A GET AT ALL. A client
   * that only POSTs learns of a moved tool list on its own relist schedule; a
   * client that holds a stream learns when the machine actually changed
   * something, and an agent that just saw a tool appear can use it in the same
   * turn. The snapshot is compared, not the event: a relist that found the same
   * 75 tools must not wake every client.
   */
  const streams = new Set();

  function notifyIfChanged() {
    let snapshot;
    try { snapshot = JSON.stringify(listTools(connection).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))); }
    catch (error) { log(`dsh-dragonbyte-host: could not compare the tool list (${error?.message || error})`); return; }
    for (const stream of streams) {
      if (stream.snapshot === snapshot) continue;
      stream.snapshot = snapshot;
      stream.res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    }
  }

  /**
   * Hold one SSE stream open for a client that asked for one.
   *
   * ⚠ AN UNLOADED STREAM IS DESTROYED, NOT JUST FORGOTTEN. The response keeps
   * the socket and the process's event loop; leaving one in the set after its
   * request aborted is a slow leak that only shows as memory after a day.
   */
  function openStream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      // nginx's switch; the other two are the HTTP/1.1 norm for a long-lived
      // response that must be delivered as it is written.
      'x-accel-buffering': 'no',
    });
    // The client may not repeat `initialize` on the stream, so the first thing
    // it needs is the endpoint's own notice that it is speaking MCP.
    res.write(': dsh-dragonbyte-host stream\n\n');
    let snapshot = null;
    try { snapshot = JSON.stringify(listTools(connection).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))); } catch { /* reported on the next change */ }
    const stream = { res, snapshot };
    streams.add(stream);
    const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* closed below */ } }, SSE_KEEPALIVE_MS);
    keepalive.unref?.();
    const drop = () => {
      clearInterval(keepalive);
      streams.delete(stream);
    };
    req.on('close', drop);
    req.on('error', drop);
    res.on('error', drop);
  }

  function handle(req, res) {
    // ⚠ GET IS THE CHANGE CHANNEL, POST IS THE CALL CHANNEL. Anything else —
    // DELETE above all — answers 405, because this endpoint has no session to
    // terminate and a client that believes otherwise would hold a dead one.
    if (req.method === 'GET') {
      // A stream is only opened for a client that asked for one; a plain GET
      // (a health probe, a browser tab) is refused rather than held forever.
      if (!String(req.headers.accept || '').includes('text/event-stream')) {
        res.writeHead(405, { allow: 'POST, GET with Accept: text/event-stream' });
        res.end();
        return;
      }
      openStream(req, res);
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    return handlePost(req, res);
  }

  async function handlePost(req, res) {
    let message;
    try { message = await readBody(req); }
    catch (error) { json(res, error.status ?? 400, { error: error.message }); return; }
    if (Array.isArray(message)) { json(res, 400, { error: 'batch requests are not supported' }); return; }

    const { id, method, params } = message ?? {};
    const isNotification = id === undefined;
    const reply = (result) => {
      if (isNotification) { res.writeHead(202); res.end(); }
      else json(res, 200, { jsonrpc: '2.0', id, result });
    };
    const fail = (code, text) => {
      if (isNotification) { res.writeHead(202); res.end(); }
      else json(res, 200, { jsonrpc: '2.0', id, error: { code, message: text } });
    };

    try {
      if (method === 'initialize') {
        reply({
          protocolVersion: PROTOCOL_VERSION,
          // ⚠ TRUE, BECAUSE THIS ENDPOINT REALLY DOES ANNOUNCE ONE. A client that
          // is told `false` never opens the stream, however many changes the
          // machine makes; a client told `true` that finds no GET route would
          // reconnect forever. The endpoint and this flag are one decision.
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'dsh-dragonbyte-host', version: '0.1.0' },
        });
        return;
      }
      if (method === 'ping') { reply({}); return; }
      if (method === 'tools/list') {
        reply({ tools: listTools(connection).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
        return;
      }
      if (method === 'tools/call') {
        const target = splitToolName(params?.name);
        if (!target) throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
        // ⚠ `connection.call` ALREADY TURNS A FAILURE INTO AN `isError` RESULT,
        // and that is the shape MCP wants: a tool that failed is a result the
        // model reads, not a transport error that kills the connection.
        reply(await connection.call(target.server, target.tool, params?.arguments ?? {}));
        return;
      }
      fail(-32601, `method ${method} not found`);
    } catch (error) {
      log(`dsh-dragonbyte-host: ${method} failed: ${error?.message || error}`);
      fail(Number.isInteger(error?.code) ? error.code : -32603, error?.message || 'internal error');
    }
  }

  return {
    handle,
    /** Wake every open stream whose tool list has moved. Idempotent per stream. */
    notifyIfChanged,
    /** End every held stream; called before the listener closes. */
    closeStreams() {
      for (const stream of streams) {
        try { stream.res.end(); } catch { /* already gone */ }
      }
      streams.clear();
    },
    get openStreams() { return streams.size; },
  };
}

/**
 * A loopback address or nothing.
 *
 * ⚠ NAMED, NOT DEFAULTED. An operator who asked for `0.0.0.0` and got
 * `127.0.0.1` would believe a second machine could reach this and never learn
 * otherwise; refusing says which value was rejected and why.
 */
export function loopbackHost(value) {
  const host = String(value ?? '').trim() || '127.0.0.1';
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (host === 'localhost' || bare === '::1' || (isIPv6(bare) === false && bare.startsWith('127.'))) return host;
  throw new Error(`${host} is not a loopback address; this listener serves this machine's MCP servers and has no authentication`);
}

export function serveOptions(env = process.env) {
  const rawPort = String(env.DSH_DRAGONBYTE_SERVE_PORT ?? '').trim();
  const port = rawPort ? Number(rawPort) : 3505;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`DSH_DRAGONBYTE_SERVE_PORT is not a port (${rawPort})`);
  return { host: loopbackHost(env.DSH_DRAGONBYTE_SERVE_HOST), port, path: String(env.DSH_DRAGONBYTE_SERVE_PATH ?? '/mcp').trim() || '/mcp' };
}

/**
 * Start the listener. Returns `{ server, close }`, and the caller owns the
 * lifetime: the process stays alive through this server, not through a timer.
 */
export async function serveLocalMcp({ connection, env = process.env, log = () => {}, listen = true } = {}) {
  const options = serveOptions(env);
  const endpoint = createServeEndpoint({ connection, log });
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, tools: listTools(connection).length }));
      return;
    }
    if (pathname !== options.path) { res.writeHead(404); res.end(); return; }
    // `handle` answers a POST itself and holds a GET open, so it is not
    // promise-returning for every path; the guard is only for a thrown one.
    Promise.resolve(endpoint.handle(req, res)).catch((error) => {
      log(`dsh-dragonbyte-host: request failed: ${error?.message || error}`);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
      else res.destroy();
    });
  });
  if (listen) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
    });
    log(`dsh-dragonbyte-host: serving MCP at http://${options.host}:${options.port}${options.path}`);
  }
  return {
    server, options,
    /** Tell every open client that the tool list moved. */
    notifyIfChanged: endpoint.notifyIfChanged,
    close: () => new Promise((resolve) => {
      // ⚠ ENDED BEFORE THE LISTENER CLOSES. `server.close` waits for every open
      // connection, and an SSE stream never ends on its own — a shutdown with
      // one held stream would hang the process instead of exiting.
      endpoint.closeStreams();
      server.close(() => resolve());
    }),
  };
}
