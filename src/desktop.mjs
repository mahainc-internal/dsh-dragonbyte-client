// The DSH Desktop half: a Settings section, and the bridge it drives.
//
// ⚠ THIS IS A CORDIS PLUGIN, NOT A SCRIPT. It installs into whatever DSH the
// person uses — today a desktop shell with its own local Host — and contributes
// two things that must run inside that Host, not beside it: the routes the
// Settings section calls, and the MCP bridge that must stay alive as long as the
// app does. A `bin` script cannot do either.
//
// ⚠ NOTHING HERE NEEDS AN EDGE01 SESSION. The machine holds a device token and
// nothing else. Pairing happens in a browser on edge01; this side only opens it,
// receives a one-time code on loopback, and trades the code for a token.
//
// ⚠ IT DEGRADES RATHER THAN REFUSING TO LOAD. No credential, no saved servers,
// no reachable bridge — each is a status the Settings section shows. Loading
// must never depend on the network, or an offline laptop loses its own settings
// UI.

// ⚠ A __DSH_TRANSPORT__-FREE PACKAGE BY DESIGN: nothing here may import
// `@deepseek-ai/*`. The naming rule and the tool shape are therefore stated in
// this file, and `test/local-tools.test.mjs` pins the names it produces.
import { createHash } from 'node:crypto';

import { connectServers, serveBridge } from './host.mjs';
import { credentialPath, defaultEdgeServer, loadCredential, saveCredential, specsFromConfig, withDefaultEdge } from './host-main.mjs';
import { editorCodeOf, httpBaseOf, labelOf, pairPageUrl, pairWithBrowser } from './pair.mjs';
import { fetchGatewayModels, normalizeGatewayUrl, GATEWAY_BASE_URL, syncProvider, removeProvider } from './provider.mjs';

/**
 * `mcp__<serverName>__<rawName>`, normalized to the harness function-name rules.
 *
 * ⚠ THIS IS NOT A SECOND NAMING SCHEME. The tenant side reaches the same shape
 * through `@deepseek-ai/dsh-mcp-client`'s `publicToolName`; this package cannot
 * import that (it runs on a machine with no `@deepseek-ai` dependency, by
 * design), so the same rule is applied here and the tests pin the two outputs
 * against each other.
 */
export function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_');
  if (normalized === joined && normalized.length <= 64) return normalized;
  // ⚠ THE HASH IS OVER THE IDENTITY PAIR, NOT THE JOINED STRING, and the suffix
  // is appended after truncating to leave room for it. Both details are what the
  // SDK does; a different input here would produce a different name for the same
  // tool than the tenant side registers, and the two sides would disagree.
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, 12);
  return `${normalized.slice(0, 64 - 12 - 1)}_${hash}`;
}

export const name = 'dragonbyte';
// ⚠ `settings` AND `credentials` ARE OPTIONAL, NOT REQUIRED. They are what makes
// the AI gateway usable, and a Host without them can still serve MCP servers;
// requiring them would turn a late-arriving service into a plugin that never
// loads. The registration is attempted through `ctx.inject` and skipped quietly
// when the Host has no model settings surface.
export const inject = ['webServer'];

// The address the machine registers against is the deployment's by default and
// a Settings field when someone runs another gateway.
export { GATEWAY_BASE_URL as DEFAULT_AI_GATEWAY } from './provider.mjs';

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const DEFAULT_BRIDGE = process.env.DSH_DRAGONBYTE_BRIDGE
  || 'wss://edge01.snapai.app/dragonbyte/ws';
// ⚠ RE-EXPORTED, NOT REIMPLEMENTED. The pairing flow moved into `pair.mjs` so
// the headless host runs the same one; these two names are what callers and
// tests already reach for on this module.
export { labelOf, pairPageUrl };

const json = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(payload));
};

const readBody = (req, limit = 256 * 1024) => new Promise((resolve, reject) => {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) { reject(Object.assign(new Error('request body is too large'), { status: 413 })); req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null); }
    catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
  });
  req.on('error', reject);
});

export function bridgeUrlOf(env = process.env) {
  return env.DSH_DRAGONBYTE_BRIDGE || DEFAULT_BRIDGE;
}

/**
 * A pasted `.mcp.json` document -> the spec objects the bridge and `connectServers` take.
 *
 * ⚠ THE SAME PARSER `--mcp` USES. A machine configured by hand and a machine
 * configured in this panel must mean the same thing, and a second spelling of
 * the format is how the two drift. `specsFromConfig` is that one parser.
 *
 * ⚠ WHAT THE PERSON PASTES IS WHAT THEIR EDITOR SHOWS: a standard `.mcp.json`,
 * with `mcpServers` either wrapped in the document or pasted alone.
 */
export function parseServerConfig(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  let document;
  try { document = JSON.parse(raw); }
  catch (error) { throw badRequest(`not valid JSON: ${error.message}`); }
  // ⚠ THE BARE `mcpServers` OBJECT IS ACCEPTED TOO. Copying the inner object out
  // of a larger file is an ordinary thing to do, and refusing it would be a
  // formatting rule nobody can see.
  const config = document?.mcpServers !== undefined ? document : { mcpServers: document };
  try { return specsFromConfig(config); }
  catch (error) { throw badRequest(error.message); }
}

/**
 * The saved list as the Settings box shows it: without the edge01 endpoint.
 *
 * ⚠ THE ENDPOINT IS INJECTED, NOT SAVED. `start()` appends it from code, so a
 * line for it in the editor could only be deleted and then reappear, or be
 * re-saved as if a person had typed it. Only an entry a start could have added
 * — named `edge01` and marked `local` — is hidden; an `edge01` someone saved
 * themselves has no `local` flag and stays visible as theirs.
 */
export function savedListForPanel(credential, env = process.env) {
  const list = Array.isArray(credential?.mcpServers) ? credential.mcpServers : [];
  const edge = defaultEdgeServer(env);
  if (!edge) return list;
  return list.filter((spec) => !(spec?.name === edge.name && spec?.local === true));
}

/** The saved list with the edge01 endpoint the next start will add, if absent. */
export function withInjectedEdge(list, env = process.env) {
  const specs = Array.isArray(list) ? list : [];
  const edge = defaultEdgeServer(env);
  if (!edge || specs.some((spec) => spec?.name === edge.name)) return specs;
  return [...specs, edge];
}

/** The specs this machine holds -> the document the panel shows and a person edits. */
export function serverConfigText(specs) {
  const servers = {};
  for (const spec of specs ?? []) {
    if (!spec || typeof spec !== 'object' || !spec.name) continue;
    if (spec.transport === 'http') {
      servers[spec.name] = {
        ...(typeof spec.type === 'string' ? { type: spec.type } : {}),
        url: spec.url,
        // ⚠ `local` IS SHOWN, OR A SAVE SILENTLY DROPS IT. The panel round-trips
        // through this text, so an entry that arrived marked local would come
        // back unmarked and start publishing upward on the next connect.
        ...(spec.local === true ? { local: true } : {}),
        ...(Object.keys(spec.headers ?? {}).length ? { headers: spec.headers } : {}),
      };
    } else {
      servers[spec.name] = {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(Object.keys(spec.env ?? {}).length ? { env: spec.env } : {}),
        ...(spec.local === true ? { local: true } : {}),
      };
    }
  }
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

/**
 * One MCP result -> the value a `ToolRuntime` tool body must return.
 *
 * ⚠ `register` REQUIRES `{ content, structuredContent? }`, NOT A MODEL STRING.
 * The runtime validates the returned value against the declared output schema and
 * then renders it; handing it a bare `{ content }` was the shape a different
 * runtime accepted, not this one. `isError` is lifted to a thrown error because a
 * failed call must reach the model as a failure, not as a successful result whose
 * text happens to say so.
 */
export function mcpValue(result) {
  const content = Array.isArray(result?.content) ? result.content : [{ type: 'text', text: 'the server returned nothing' }];
  if (result?.isError === true) {
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
    throw new Error(text || 'the MCP server reported an error');
  }
  return result?.structuredContent === undefined ? { content } : { content, structuredContent: result.structuredContent };
}

/**
 * The model-facing output declaration for a bridged MCP tool.
 *
 * ⚠ TEXT-LIKE BLOCKS ONLY, AND THAT LIMIT IS STATED RATHER THAN HIDDEN. A bridged
 * result can also carry an image or an embedded resource; rendering those as
 * their raw JSON would hand the model base64 it cannot use, so they are named in
 * a short placeholder. `structuredContent` is passed through untouched, which is
 * where a caller that needs the full value reads it.
 */
export function mcpOutput(rawName) {
  const render = (_args, value) => {
    const lines = (Array.isArray(value?.content) ? value.content : [])
      .map((block) => {
        if (block?.type === 'text') return block.text;
        if (block?.type === 'image') return `[image: ${block.mimeType ?? 'unknown type'}; only text is shown here]`;
        return `[${String(block?.type ?? 'unknown')} result; only text is shown here]`;
      })
      .filter((line) => line !== undefined && line !== '');
    return [{ type: 'text', text: lines.length ? lines.join('\n') : `(${rawName} returned no text)` }];
  };
  return {
    schema: {
      type: 'object',
      properties: { content: { type: 'array', items: {} }, structuredContent: { type: 'object' } },
      required: ['content'],
      additionalProperties: false,
    },
    render,
  };
}

/** One spec -> the line this panel shows and a person edits. */
function apply(ctx, config = {}) {
  const bridgeUrl = config.bridgeUrl || bridgeUrlOf();
  const state = {
    credential: null,
    catalog: null,
    session: null,
    status: 'idle',
    error: '',
    connecting: null,
    // Tools registered on this Host for the machine's own agent: public name ->
    // disposer. Kept so a changed address or a changed tool list can be swapped
    // without leaving a stale definition answering.
    localTools: new Map(),
    // Filled by the `settings`/`credentials` injection below; null on a Host
    // that has no model settings surface.
    models: null,
    gatewayModels: [],
    gatewayError: '',
  };

  // ⚠ A LOAD IN FLIGHT MUST NOT OVERWRITE A SAVE THAT LANDED WHILE IT READ.
  // `load()` runs at apply and again after pairing; the read is asynchronous,
  // so a save that completes in between would be clobbered by the older copy
  // the load had already asked for — the field would snap back to the previous
  // value and the save would look ignored. Every in-memory change bumps this.
  let credentialVersion = 0;

  async function load() {
    const version = credentialVersion;
    try {
      const value = await loadCredential();
      if (version === credentialVersion) state.credential = value;
    }
    catch (error) { state.error = error?.message || String(error); state.status = 'error'; }
  }

  /** Assign and persist in one step, so a load in flight cannot undo it. */
  async function commitCredential(value) {
    credentialVersion += 1;
    state.credential = value;
    await saveCredential(value);
  }

  /**
   * The gateway this machine will register and ask.
   *
   * ⚠ A SAVED ADDRESS WINS OVER THE DEPLOYMENT DEFAULT, AND NOTHING IS WRITTEN
   * HERE. The choice lives in the credential because that is the one file that
   * already belongs to this machine; reading it per use is what lets a person
   * change the address and have the next refresh, restart or reconnect follow
   * it without a migration.
   */
  const gatewayUrl = () => state.credential?.aiGateway || GATEWAY_BASE_URL;

  /** Ask the gateway what models this device token may use, then register them. */
  async function refreshGatewayModels({ fetchImpl = fetch } = {}) {
    if (!state.credential?.token) return;
    const baseURL = gatewayUrl();
    try {
      const { models } = await fetchGatewayModels(state.credential.token, { baseURL, fetchImpl });
      state.gatewayModels = models;
      state.gatewayError = '';
    } catch (error) {
    // ⚠ A REFUSED TOKEN WITHDRAWS THE ROUTE. Leaving a provider whose key the
      // gateway rejects turns "you were disconnected" into "every model fails".
      state.gatewayModels = [];
      state.gatewayError = error?.message || String(error);
    }
    // ⚠ THE ROUTE FOLLOWS THE ANSWER ON BOTH PATHS. A refresh that now succeeds
    // must restore a route a previous refusal removed, and one that fails must
    // remove it — `syncProvider` decides from `gatewayModels` alone.
    if (state.models && state.credential?.token) {
      try {
        await syncProvider({ settings: state.models.settings, credentials: state.models.credentials, token: state.gatewayModels.length ? state.credential.token : '', models: state.gatewayModels, baseURL });
      } catch (error) {
        state.gatewayError = error?.message || String(error);
      }
    }
  }

  /** Stop the MCP clients and the socket. Safe to call repeatedly. */
  async function stop() {
    state.session?.close?.();
    state.session = null;
    if (state.catalog) { await state.catalog.close?.().catch(() => {}); state.catalog = null; }
    for (const dispose of state.localTools.values()) { try { dispose(); } catch {} }
    state.localTools.clear();
    state.status = 'idle';
  }

  /**
   * Register the machine's own MCP tools on this Host's tool runtime.
   *
   * ⚠ THE OLD GENERATION IS DISPOSED BEFORE THE NEW ONE IS REGISTERED, and a
   * tool that left the list is removed rather than left registered to fail at
   * call time. A re-pair under a different address replaces `dbt1`, and the new
   * account's tool set is a different set — keeping the old definitions would
   * leave a person looking at another account's tools until the app restarts.
   *
   * ⚠ NO TOOL RUNTIME IS NOT AN ERROR. A Host without the `tools` service (a
   * bare harness) still serves the bridge; it simply has no agent to register on.
   */
  function syncLocalTools(catalog) {
    const toolsService = state.tools;
    if (!toolsService || typeof toolsService.register !== 'function') return;
    const local = catalog.localServers();
    const serverOnly = local.length > 1;
    const wanted = [];
    for (const server of local) {
      for (const tool of server.tools) {
        // ⚠ THE SERVER NAMES ITS TOOLS ONLY WHEN THAT ADDS INFORMATION. One edge01
        // endpoint publishes several tool sets under one flat namespace; naming
        // the server would put `edge01` between the family and the verb for every
        // one of them (`mcp__dragonbyte__edge01__whoami`), which is a machine name
        // where a capability name belongs. With a single local entry the tools
        // keep their own names, `mcp__dragonbyte__whoami`. A second local server
        // is what makes the name load-bearing again, so then — and only then —
        // it is put back, or the two would collide.
        const publicName = publicToolName('dragonbyte', serverOnly ? `${server.name}__${tool.name}` : tool.name);
        wanted.push({ publicName, server: server.name, rawName: tool.name, inputSchema: tool.inputSchema });
      }
    }
    for (const [name, dispose] of state.localTools) {
      if (wanted.some((entry) => entry.publicName === name)) continue;
      try { dispose(); } catch {}
      state.localTools.delete(name);
    }
    for (const entry of wanted) {
      if (state.localTools.has(entry.publicName)) continue;
      try {
        // ⚠ THREE THINGS THIS SHAPE MUST GET RIGHT, AND A WRONG ONE IS SILENT.
        // The runtime reads the argument schema from `parameters` (not
        // `inputSchema`, which it ignores), refuses a registration with no
        // `output.render`, and takes the body's return value as the canonical
        // value it then renders. The old shape was accepted by a different
        // runtime and produced no tool here at all.
        const dispose = toolsService.register({
          name: entry.publicName,
          description: `DragonByte MCP tool ${entry.server}/${entry.rawName}`,
          parameters: entry.inputSchema ?? { type: 'object', additionalProperties: true },
          output: mcpOutput(entry.rawName),
          execute: async (args) => mcpValue(await catalog.call(entry.server, entry.rawName, args ?? {})),
        });
        state.localTools.set(entry.publicName, dispose);
      } catch (error) {
        state.error = error?.message || String(error);
      }
    }
  }

  async function start() {
    if (state.connecting) return state.connecting;
    state.connecting = (async () => {
      await stop();
      // ⚠ AN UNPAIRED MACHINE STILL CONNECTS ITS OWN SERVERS. The list on this
      // machine is what the Desktop agent uses; pairing only adds the bridge and
      // the edge01 token. Refusing to start without one left a person who had
      // listed servers with no tool at all until they paired.
      // ⚠ ONE FORM, WRITTEN WHERE THE LIST IS EDITED AND READ HERE UNCHANGED.
      // The credential holds the spec objects `connectServers` takes, so
      // re-parsing them as a `{command|url}` config would read a stdio spec as
      // a server that "needs either command or url".
      // ⚠ THE CREDENTIAL'S LIST IS THE TRUTH, EVEN WHEN IT IS EMPTY. The bridge
      // record seeds only a credential that has no `mcpServers` field at all (a
      // hand-built file, a lost one). It used to be read on every start and
      // committed unconditionally, so a record that was empty — a device that
      // never saved, or one whose entry another host sharing the same device id
      // overwrote — erased the saved list on the next app update. An empty array
      // is a person's answer ("share nothing"), not a missing value.
      const hasSaved = Array.isArray(state.credential?.mcpServers);
      let saved = hasSaved ? state.credential.mcpServers : [];
      if (!hasSaved) {
        try {
          const code = await editorCodeOf({ bridgeUrl, token: state.credential.token });
          if (code) {
            const url = `${httpBaseOf(bridgeUrl)}/dragonbyte/pair/servers?code=${encodeURIComponent(code)}`;
            const response = await fetch(url, { cache: 'no-store' });
            if (response.ok) {
              const body = await response.json();
              const seeded = Array.isArray(body?.mcpServers) ? body.mcpServers : [];
              if (seeded.length) {
                await commitCredential({ ...(state.credential ?? {}), mcpServers: seeded });
                saved = seeded;
              }
            }
          }
        } catch { /* offline: there is nothing to seed */ }
      }
      // ⚠ THE EDGE ENTRY IS A DEFAULT BESIDE THE SAVED LIST, NEVER IN IT. A
      // person who deletes every server means it only while this endpoint is not
      // the thing they are sharing; keeping the two apart is what stops a save
      // from either resurrecting it or silently dropping it.
      const specs = withDefaultEdge(saved);
      // ⚠ AN EMPTY LIST IS NOT PUBLISHED, BUT A DEFAULT EDGE ENTRY IS A LIST. The
      // endpoint switched on means there is something to connect; only with it
      // off does "no saved servers" still mean "configured but not connected".
      if (!specs.length) { state.status = 'no-servers'; return; }
      state.status = 'connecting';
      // ⚠ THE TOKEN IS READ HERE, NOT FROZEN INTO A HEADER. A local entry's
      // `Authorization` carries the placeholder, and this is what resolves it to
      // the token that is live at the moment each transport is built — including
      // the one a later `reconnect` builds after a rotation.
      const catalog = await connectServers(specs, { log: () => {}, getToken: () => state.credential?.token ?? '' });
      state.catalog = catalog;
      catalog.onLocalChange(() => { syncLocalTools(catalog); });
      syncLocalTools(catalog);
      // ⚠ A LOCAL ENTRY IS STILL A REASON TO DIAL THE BRIDGE. `catalog.servers`
      // holds only what is published upward, so a machine whose entries are all
      // local — the desktop whose tools all live on edge01 — would stop here and
      // never appear in the tenant's device list, though its tools are already
      // registered. The socket is also what renews the token and answers the
      // `config` frame, so skipping it strands the credential.
      if (!catalog.catalog.servers.length && !catalog.localServers().length) {
        state.status = 'no-servers'; await catalog.close(); state.catalog = null; return;
      }
      // ⚠ NO TOKEN, NO BRIDGE — BUT THE TOOLS STAY. Without one there is no
      // tenant to serve and nothing to renew, so the socket is skipped; the local
      // registrations above are the whole point and must not be thrown away.
      if (!state.credential?.token) { state.status = 'connected'; state.error = ''; return; }
      state.session = serveBridge({
        url: bridgeUrl,
        token: state.credential.token,
        refreshToken: state.credential.refreshToken ?? '',
        expiresAt: state.credential.expiresAt ?? 0,
        tenantId: state.credential.tenantId || '',
        catalog: catalog.catalog,
        call: catalog.call,
        // ⚠ THE SAME PREDICATE `start()` USED TO DECIDE IT SHOULD DIAL AT ALL.
        // `serveBridge` refuses a catalog with nothing in it; naming the local
        // servers is what distinguishes "publishes nothing by design" from
        // "has nothing to serve", so a desktop whose tools all live on edge01
        // keeps its socket instead of erroring on the very start that registered
        // those tools.
        localServers: () => catalog.localServers(),
        // ⚠ `connect` IS AN INJECTED DEPENDENCY, NOT A REFERENCE TO GLOBAL
        // WebSocket — `serveBridge` defaults it to `undefined` so a test can
        // drive the protocol without a socket. Omitting it here made `open()`
        // throw `connect is not a function` on every start, so the machine
        // held an open MCP connection, showed nothing, and never dialed the
        // bridge. `host-main.mjs` has always passed this line.
        connect: (url, { headers }) => new WebSocket(url, { headers }),
        // ⚠ THE BRIDGE'S `servers` FRAME IS AN ECHO, NOT AN EDIT. It answers the
        // record this device already saved, so applying it would copy a stale or
        // foreign entry back into memory — and the next token refresh persists
        // memory. Every real change goes through `saveServers`, which commits the
        // credential and restarts; the frame only triggers the re-list below.
        // (Ignoring it is `serveBridge`'s default, named here on purpose.)
        // ⚠ A ROTATED TOKEN INVALIDATES THE EDGE01 CONNECTION THAT USED THE OLD
        // ONE. The local entry's `${dbt1}` was resolved when its transport was
        // built, so without this the machine keeps speaking as the previous
        // credential — and a grant change made under the new one is invisible.
        // Rebuilding also re-lists, which is what re-registers the tool set.
        onRotated: () => { void catalog.refreshCredentials(); },
        // ⚠ A SAVED LIST MAY HAVE CHANGED WHAT THIS MACHINE SERVES. The bridge
        // answers `config` on this socket; re-reading the tool list there means a
        // Settings change needs no restart to become visible.
        onCheck: () => { void catalog.checkTools(); },
      });
      const session = state.session;
      catalog.onCatalog((next) => session.republish(next));
      // ⚠ THE DESKTOP DID NOT PERSIST A REFRESHED TOKEN, AND THAT WAS A BUG.
      // `host-main.mjs` wired this; this file did not, so a token the bridge
      // rotated was held only in memory. The next restart then presented the
      // expired one and every call failed until the machine was paired again.
      session.onRefresh?.(({ token, expiresAt }) => {
        void commitCredential({ ...(state.credential ?? {}), token, expiresAt }).catch(() => {});
      });
      state.status = 'connected';
      state.error = '';
    })().catch((error) => {
      state.status = 'error';
      state.error = error?.message || String(error);
    }).finally(() => { state.connecting = null; });
    return state.connecting;
  }

  /**
   * Open the pairing page and trade the finished sign-in for a credential.
   *
   * ⚠ THE FLOW LIVES IN `pair.mjs` AND THIS ONLY STORES WHAT IT RETURNS. The
   * headless host runs the same two routes, so a copy here would be a second
   * reading of the bridge's contract — and the one that drifted would report a
   * pairing the other could not make.
   */
  async function pair({ tenantId }) {
    const credential = await pairWithBrowser({ bridgeUrl, tenantId });
    state.credential = {
      token: credential.token,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAt,
      tenantId: credential.tenantId,
      mcpServers: state.credential?.mcpServers ?? [],
      // ⚠ THE GATEWAY SURVIVES A RE-PAIR. It is a property of this machine's
      // configuration, not of the token being replaced.
      ...(state.credential?.aiGateway ? { aiGateway: state.credential.aiGateway } : {}),
    };
    await commitCredential(state.credential);
    await start();
    void refreshGatewayModels();
    return { tenantId: state.credential.tenantId };
  }

  /**
   * Adopt a device token typed into Settings.
   *
   * ⚠ THIS IS THE PATH THAT DOES NOT NEED A BROWSER OR A CODE. A token minted in
   * the tenant's own Settings -> DragonByte proves the same thing a pairing code
   * does, and this machine already knows how to hold one: the headless host has
   * taken a pasted token since it existed. Refusing it here only meant a desktop
   * had to route the same proof through a page instead.
   *
   * ⚠ THE PREFIX IS CHECKED BEFORE ANYTHING IS SAVED. A pasted line that is not
   * a device token is a paste mistake, not a credential — writing it would make
   * "paired" true and every call fail afterwards.
   */
  async function adoptToken(text) {
    const token = String(text ?? '').trim();
    if (!token) throw badRequest('a device token is required');
    if (!/^dbt1[.A-Za-z0-9_-]+$/.test(token)) throw badRequest('that is not a device token (it should start with dbt1)');
    await commitCredential({ token, refreshToken: '', expiresAt: 0, tenantId: '', mcpServers: state.credential?.mcpServers ?? [], ...(state.credential?.aiGateway ? { aiGateway: state.credential.aiGateway } : {}) });
    await start();
    void refreshGatewayModels();
  }

  /**
   * Save the list the panel holds, then reconnect with it.
   *
   * ⚠ THE BRIDGE IS WRITTEN FIRST, AND THE CREDENTIAL ONLY AFTER IT AGREES. The
   * bridge re-reads this list on the machine's next start, so a save that never
   * reached it must not look saved here. The credential copy is what lets an
   * offline start publish the list the person last confirmed.
   *
   * ⚠ AN EMPTY LIST IS SAVED, NOT SKIPPED. Deleting every server is how a
   * machine stops sharing; `start()` then publishes nothing and says so.
   */
  async function saveServers(text) {
    // ⚠ A REFUSED LIST IS THE PANEL'S 400, NOT A 500. `editorCodeOf` takes the
    // constructor so a bridge message stays the status a caller sees; a plain
    // Error here would report "the bridge refused that server list" as an
    // internal failure and lose the one sentence that says what to fix.
    // ⚠ THE EDGE01 ENDPOINT SURVIVES A SAVE. The box does not show it (it is
    // injected on every start), so a save that wrote only the box's text would
    // drop an entry the person never saw and never chose to remove.
    const specs = withInjectedEdge(parseServerConfig(text));
    // ⚠ THE WHOLE LIST IS MIRRORED, `local` ENTRIES INCLUDED. The record is this
    // machine's settings, and `local` already decides what is published; keeping
    // a local entry out of the mirror would make a restored credential lose it.
    await editorCodeOf({ bridgeUrl, token: state.credential?.token, mcpServers: specs, fail: badRequest });
    await commitCredential({ ...(state.credential ?? {}), mcpServers: specs });
    await start();
  }

  /**
   * Point this machine at another AI gateway and register its models there.
   *
   * ⚠ THE ADDRESS IS SAVED BEFORE IT IS TESTED, AND AN ANSWER THAT FAILS IS
   * REPORTED, NOT REVERTED. A gateway still being brought up is a reason to
   * keep the address and show its error, not to silently go back to a host the
   * person just said is wrong; the field and the error sentence together say
   * what is saved and what it did.
   */
  async function saveGateway(text) {
    let baseURL;
    try { baseURL = normalizeGatewayUrl(text); }
    catch (error) { throw badRequest(error.message); }
    await commitCredential({ ...(state.credential ?? {}), aiGateway: baseURL });
    await refreshGatewayModels();
  }

  const publicStatus = () => ({
    status: state.status,
    ...(state.error ? { error: state.error } : {}),
    tenantId: state.credential?.tenantId || '',
    paired: Boolean(state.credential?.token),
    // ⚠ THE GATEWAY IS AN ADDRESS A PERSON MAY CHANGE. It is shown in the same
    // text form the route accepts, so the panel edits what it displays.
    aiGateway: gatewayUrl(),
    aiGatewayIsDefault: !state.credential?.aiGateway,
    // ⚠ THE NAME THE TENANT SAW AT PAIRING, SHOWN BACK HERE. It is the same
    // `labelOf()` sent to the bridge in `pair`, so Settings names this machine
    // exactly as the tenant's device list does. A person running two machines
    // with alike hostnames sets `DSH_DRAGONBYTE_LABEL` to tell them apart.
    label: labelOf(),
    // The list as the document a person pastes, because this panel is where it
    // is edited. ⚠ THE EDGE01 DEFAULT IS NOT IN IT, AND IT IS NOT A SAVE'S JOB.
    // `start()` injects that entry from code on every connect (and the editor
    // re-adds it on a save, see `saveServers`), so showing it in the box would
    // offer a person a line they cannot meaningfully remove — deleting it would
    // only bring it back on the next start. What the box shows is what the
    // machine shares, and the endpoint is this machine's own door, not a share.
    servers: serverConfigText(savedListForPanel(state.credential)),
    credentialPath: credentialPath(),
    // ⚠ A COUNT, NOT THE MODELS. The panel edits which gateway is asked and
    // reports whether asking produced models, with a failure sentence when it
    // did not, so a person can tell "paired but the gateway refused this token"
    // from "paired and working".
    modelCount: state.gatewayModels.length,
    ...(state.models ? {} : { modelsUnavailable: 'this Host has no model settings' }),
    ...(state.gatewayError ? { gatewayError: state.gatewayError } : {}),
  });


  const routes = [
    ctx.webServer.register({
      kind: 'prefix', path: '/dragonbyte',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://host.invalid');
        try {
          if (url.pathname === '/dragonbyte/status' && req.method === 'GET') return json(res, 200, publicStatus());
          if (url.pathname === '/dragonbyte/pair' && req.method === 'POST') {
            const body = await readBody(req);
            await pair({ tenantId: typeof body?.tenantId === 'string' ? body.tenantId : '' });
            return json(res, 200, publicStatus());
          }
          if (url.pathname === '/dragonbyte/token' && req.method === 'PUT') {
            const body = await readBody(req);
            await adoptToken(body?.token);
            return json(res, 200, publicStatus());
          }
          if (url.pathname === '/dragonbyte/servers' && req.method === 'PUT') {
            const body = await readBody(req);
            await saveServers(typeof body?.text === 'string' ? body.text : '');
            return json(res, 200, publicStatus());
          }
          if (url.pathname === '/dragonbyte/gateway' && req.method === 'PUT') {
            const body = await readBody(req);
            await saveGateway(typeof body?.url === 'string' ? body.url : '');
            return json(res, 200, publicStatus());
          }
          if (url.pathname === '/dragonbyte/credential' && req.method === 'DELETE') {
            await commitCredential({ token: '', refreshToken: '', expiresAt: 0, tenantId: '', mcpServers: state.credential?.mcpServers ?? [], ...(state.credential?.aiGateway ? { aiGateway: state.credential.aiGateway } : {}) });
            await stop();
            // ⚠ DISCONNECT WITHDRAWS THE MODELS TOO. The device token was the
            // provider's only credential; leaving the route behind would keep
            // stale models in the picker that every call then fails to use.
            state.gatewayModels = [];
            state.gatewayError = '';
            if (state.models) await removeProvider(state.models).catch(() => {});
            return json(res, 200, publicStatus());
          }
          if (url.pathname === '/dragonbyte/reconnect' && req.method === 'POST') {
            await start();
            return json(res, 200, publicStatus());
          }
          return json(res, 404, { error: 'not found' });
        } catch (error) {
          return json(res, Number.isInteger(error?.status) ? error.status : 500, { error: error?.message || 'dragonbyte failed' });
        }
      },
    }),
  ];

  ctx.effect(() => () => {
    for (const dispose of routes) dispose();
    void stop();
  }, 'dragonbyte: routes and bridge');

  // ⚠ OPTIONAL SERVICES ARE INJECTED, NOT DECLARED REQUIRED. `settings` is
  // disabled on a Host with no profile context (base bundle guards it), so a
  // required inject would keep this whole plugin — MCP serving included — from
  // loading on exactly the Hosts that pair machines.
  // ⚠ A HOST WITHOUT `inject` HAS NO SERVICE GRAPH AT ALL, so there is no model
  // settings surface to register into. `typeof` rather than a try/catch: the
  // absence is a fact about the Host, not a failure of the registration.
  if (typeof ctx.inject === 'function') ctx.inject(['settings', 'credentials'], (scope) => {
    state.models = { settings: scope.settings, credentials: scope.credentials };
    // ⚠ THE FIRST SYNC HAPPENS AFTER LOAD, NOT AT APPLY. A credential on disk is
    // the ordinary case; waiting for a pair would register nothing for a machine
    // that has been paired for weeks.
    void load().then(async () => {
      await refreshGatewayModels();
      await start();
    }).catch(() => {});
    scope.effect(() => () => { state.models = null; }, 'dragonbyte: model registration');
  });

  // ⚠ THE TOOL RUNTIME IS A SEPARATE INJECTION FROM MODEL SETTINGS. A Host can
  // have one and not the other, and a local server's tools are useful on a Host
  // that registers no models at all.
  if (typeof ctx.inject === 'function') ctx.inject(['tools'], (scope) => {
    state.tools = scope.tools;
    // A catalog built before `tools` arrived has no registrations yet; this is
    // what registers the tools of a machine that paired on a previous run.
    if (state.catalog) syncLocalTools(state.catalog);
    scope.effect(() => () => { state.tools = null; }, 'dragonbyte: local tools');
  });

  void load().then(() => start()).catch(() => {});
}

export { apply };
