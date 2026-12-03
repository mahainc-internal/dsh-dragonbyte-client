# dsh-dragonbyte-client

Share the MCP servers running on **your own machine** with a DSH tenant, without
opening a port, without a public name, and without moving the servers off your
laptop.

Two ways to run it, and they install differently:

| Where | What you get | How it installs |
| --- | --- | --- |
| a DSH Desktop (or any DSH Host) | `Settings -> DragonByte`, with pairing, the bridged servers and status | as a DSH **plugin bundle** |
| a plain machine | a headless host process | `npx -y dsh-dragonbyte-client` |

## In DSH Desktop

Install the bundle through the Plugin Manager, or point it at the npm package:

```
Plugin Manager -> install  dsh-dragonbyte-client
Settings -> DragonByte -> Pair this machine
```

Once paired, the panel's **MCP servers** box is where this machine's own servers
are edited. The edge01 endpoint is not in that box and does not need to be: every
start adds it as a `local` entry, beside whatever the box holds —

```json
"edge01": {
  "url": "https://edge01.snapai.app/dragonbyte/mcp",
  "headers": { "Authorization": "Bearer ${dbt1}" },
  "local": true
}
```

It is kept out of the box on purpose: the box is the *saved* list, and a save
writes exactly what it holds, so a default shown there would either be persisted
as if a person had typed it or be dropped on the next save. `local` keeps the
endpoint off the bridge, and `DSH_DRAGONBYTE_EDGE_URL=off` in the Host's
environment switches it off.

So a desktop that shares nothing of its own still registers what edge01 grants
the signed-in address, and a desktop that shares its own servers gets both. On
the Desktop's own agent a local entry keeps its own tool names —
`mcp__dragonbyte__whoami` — because a single local server needs no prefix to stay
unambiguous; a second local entry puts the server name back
(`mcp__dragonbyte__alpha__whoami`). The `--serve` listener names every tool
`mcp__<server>__<tool>`.

`github:mahainc-internal/dsh-dragonbyte-client` still works as an install
source, but the published npm package is what a release ships.

Pairing opens your browser on `edge01.snapai.app`, where you sign in with the
Google account that owns the DSH tenants. Approve it and the machine comes back
paired. There is nothing to copy and no token to paste.

**Once paired, the pair button is gone and the panel names the machine.** A
second pairing would mint a second device record for a machine that already has
one, so a paired machine offers **Reconnect** and **Disconnect** instead. The
name shown is this machine's OS hostname — the same one the tenant's device list
shows — overridden by `DSH_DRAGONBYTE_LABEL` when two machines have alike
hostnames.

**A paired machine serves every tenant that account owns.** There is no tenant
picker: which tenants an address owns is a registry question the bridge answers
on every publish, so handing the choice to a person would only be a way to
answer it wrongly.

**The MCP server list is a pasted `.mcp.json`.** Paste the file your editor
already uses — `{ "mcpServers": { "name": { "url": … } } }` or
`{ "command": …, "args": […] }`, with optional `headers` and `env`; the bare
inner object is accepted too. **Save servers** writes the list to the bridge
first — a refused list never looks saved — and only then to the local
credential, which is what this machine holds. **The credential is the source of
truth; the bridge record is only a seed for a credential that has no list field
at all** (a hand-built or lost file) and never replaces a list already on disk —
neither an empty one nor one the person emptied on purpose. Deleting every entry
is a real answer: the machine stops sharing and says so instead of publishing an
empty catalog.

## AI models

**Pairing is the whole configuration.** The device token this machine already
holds is a credential the DSH AI gateway accepts, so once paired the plugin adds
the gateway's models to DSH's model picker on its own. There is no second
sign-in.

**The gateway address is optional, and editable in Settings.** Leave it empty to
use this deployment's own gateway (`https://io.snapai.app:8443/v1`), or type
another one — a bare host such as `https://gw.example.test:8443` means that
host's `/v1` root. **Save gateway** stores the address in the local credential
and re-reads that gateway's model list before registering them, so the picker
follows the one you chose. The setting belongs to the machine, not the token:
pairing again or disconnecting leaves the chosen address in place, and clearing
the field returns to the default.

Every model is registered with a 400,000-token context window and both `text`
and `image` input, because the gateway's model list reports neither.

**Disconnect withdraws the models as well as the MCP tools.** A token the gateway
refuses removes the provider rather than leaving models in the picker that every
call then fails to use.

⚠ **The registration needs a Host that mounts model settings.** A Host without a
profile context has no Models page and no settings service; on it the plugin
still serves MCP servers and the panel says so instead of failing.

⚠ **The device token lives seven days, and revocation — not expiry — is what
withdraws a machine.** Both the bridge and the gateway check the revocation list
per request, so Disconnect takes effect without waiting for the token to age out.

The pairing page no longer has an editor. It signs a browser in and hands the
code back to the machine; the list has one home, and this is it.

⚠ **The browser step is not optional, and it cannot happen inside the app.** A
desktop shell serves its UI from an `app://` origin, which Firebase will never
accept as an authorized domain. The pairing page is therefore served by the
bridge on `edge01.snapai.app`; the app only opens it and waits on `127.0.0.1` for
the one-time code that comes back.

## On a plain machine

```sh
npx -y dsh-dragonbyte-client
#    opens a browser; sign in with the Google account that owns the tenants
#    then answer once for each MCP server (or pass --mcp ./mcp.json)
```

**The first run pairs through a browser, exactly as DSH Desktop does.** The
machine registers a handle on the bridge, opens `edge01.snapai.app`, and waits.
Signing in there hands the code back to the waiting machine over the bridge, so
nothing has to be copied. A machine with no browser still works: the URL is
printed, and opening it anywhere finishes the pairing.

The credential is saved in `~/.config/dsh-dragonbyte/credential.json` and the
host renews its own token before it expires.

`--name` sets what the tenant's device list calls this machine. It is spent at
pairing, because that is when the bridge records the name, so pass it on the
first run; `DSH_DRAGONBYTE_LABEL` does the same thing through the environment.

## What it does

One outbound WebSocket to `edge01.snapai.app/dragonbyte/ws`, then it publishes a
catalog of your MCP tools upward and answers calls on that socket. A DSH tenant
gets one tool per bridged entry, named `mcp__dragonbyte_<server>__<tool>`.

The connection points downward on purpose: your machine has no public name, no
certificate and no inbound port, so giving it one is the whole problem this
avoids.

## Supported MCP servers

| Transport | How to enter it | Notes |
| --- | --- | --- |
| `stdio` | `{ "command": …, "args": [...] }` | spawned on this machine, inherits its environment |
| `http` | `{ "url": "https://host/path", "headers": {...} }` | Streamable HTTP, optional static headers |

Not supported, and refused rather than half-connected: legacy SSE transport,
OAuth-protected servers, and anything that is not one of the two rows above.

### Tools on edge01: the endpoint is on by default

Every run adds one entry — `edge01` — pointing at this deployment's MCP endpoint
and marked `local`, so this machine's own agent gets whatever
`edge01.snapai.app/dragonbyte/mcp` grants the signed-in address, without that
endpoint being published to any tenant:

```json
{
  "mcpServers": {
    "edge01": {
      "url": "https://edge01.snapai.app/dragonbyte/mcp",
      "headers": { "Authorization": "Bearer ${dbt1}" },
      "local": true
    }
  }
}
```

The entry is a **default beside your saved list, never in it**: your saved
servers are kept exactly as typed, and an `edge01` entry you saved yourself wins
over the default by name. It is rebuilt from code on every start, so a rename or
a URL change needs no edit here.

- `DSH_DRAGONBYTE_EDGE_URL` overrides the address; a bare `off` (or `none`,
  `false`, `0`) switches the default entry off.
- `${dbt1}` is a placeholder, not a token. It is replaced with the live device
  token when the transport is built, so a rotation reaches the next connect and
  nothing with a seven-day expiry is written anywhere.

**Every listed server is callable from both this machine and the tenant.** An
entry is connected, registered on this machine's own agent, and published to the
tenant — so a tool in your list is usable by your Desktop agent and by the tenant
alike.

`"local": true` suppresses only the publish, not the local registration. It is
for a server that must not be handed to a tenant: edge01's MCP endpoint (a
published one hands the tenant a tool that calls back into the server that served
it — a loop, not a capability), or a server only this machine can reach, such as
a loopback port a tenant could never dial. A `local` entry is **not** written
into this device's bridge record — the record holds only what a tenant may
call — and the default `edge01` entry is rebuilt on every start rather than
saved, so it never appears in the editor or comes back as a saved server.

**The `edge01` endpoint is injected, and Settings never shows it.** It is added
to every connect from code, so the box would only offer a line that comes back
after it is deleted; a save puts it back, which is why removing every line you
did type still leaves the endpoint working. An `edge01` entry you saved yourself
has no `local` flag and stays visible as yours.

**Deleting every entry in Settings is the machine's answer, not the bridge's.**
The credential holds the empty list (with the `local` entries the machine also
has), the plugin stops sharing and says so, and that empty list is saved to the
bridge record too. A start never reads the bridge record back over a list field
that is present — so a record left empty by a save and one that was never
written look the same to a running machine, and neither erases what it holds.

`${dbt1}` is a placeholder, not a token. It is replaced with the live device
token when the transport is built, so a rotation reaches the next connect and
nothing with a seven-day expiry is written into a saved `.mcp.json`. The tools
then appear as `mcp__dragonbyte__<tool>` on the Desktop's own agent — the server
name joins the name only when a second local entry makes it necessary.

**The tool set is decided by the signed-in email, not by the entry.** The
endpoint verifies the token, reads the address out of it, and answers
`tools/list` with what that address may call. Re-pairing under another account
replaces the token, and the client disposes the old registrations and re-lists,
so no tool from the previous account stays registered.

Limits worth knowing before you plan around them:

- **16 servers** per machine; a name must match `[a-z][a-z0-9-]{0,31}`.
- **A tool result over 4 MiB is refused.** Serving large files as base64 through
  this path will not work.
- **A server that fails to connect is skipped**, and the others still serve. If
  none connect, the host publishes nothing rather than binding a tenant to a
  machine that can do nothing.
- **Calls are at-most-once.** A timed-out call is reported as "may have run" and
  is never retried, because a local MCP tool is an arbitrary side effect.

## Where settings live

| What | Where |
| --- | --- |
| the device token and tenant binding | `~/.config/dsh-dragonbyte/credential.json` (0600) |
| the MCP server list | `Settings -> DragonByte`, held in the credential and mirrored to the bridge's paired-device store so the tenant can call it |
| revocation | `Settings -> DragonByte -> Disconnect` |

Override the config location with `DSH_DRAGONBYTE_CONFIG_DIR`.

## Run it headless

```sh
# first run: pairs through a browser (or takes DSH_DRAGONBYTE_TOKEN)
dsh-dragonbyte-host

# later runs: everything comes from the credential file
dsh-dragonbyte-host --bridge wss://edge01.snapai.app/dragonbyte/ws
```

| Flag / variable | Meaning |
| --- | --- |
| `--bridge <url>` | bridge WebSocket; defaults to `DSH_DRAGONBYTE_BRIDGE` or the edge01 URL |
| `--mcp <mcp.json>` | a standard `{ "mcpServers": { … } }` file instead of the saved list |
| `--name <name>` | what the tenant's device list calls this machine (default: its hostname) |
| `--tenant <id>` | required only when this address owns more than one tenant |
| `--serve` | also answer this machine's MCP clients on a loopback HTTP listener (see below) |
| `DSH_DRAGONBYTE_TOKEN` | skips the browser and uses a device token you already hold |
| `DSH_DRAGONBYTE_EDGE_URL` | the default `edge01` entry's address; `off` switches that entry off |
| `DSH_DRAGONBYTE_CONFIG_DIR` | where `credential.json` lives |
| `DSH_DRAGONBYTE_SERVE_PORT` | listener port for `--serve` (default `3505`) |
| `DSH_DRAGONBYTE_SERVE_HOST` | listener host; must be loopback, refused by name otherwise |
| `DSH_DRAGONBYTE_SERVE_PATH` | listener path (default `/mcp`) |

`--help` exits without prompting, and a run with a saved credential never asks
for input — which is what lets it run under a supervisor or a login item.

## Let another agent on this machine use the same servers

`--serve` publishes this machine's servers — published **and** `local` entries —
as one MCP endpoint on `127.0.0.1:3505/mcp`. A second agent (a CLI, an editor, a
DSH Desktop) connects with:

```json
{ "mcpServers": {
    "edge01-agent": { "url": "http://127.0.0.1:3505/mcp" } } }
```

Tools are named `mcp__<server>__<tool>`, so two servers offering `run` stay
distinct. **The bind address is the access boundary**: there is no token, because
there is no remote caller, and a host setting that is not loopback (`0.0.0.0`,
a tailnet address) is refused by name rather than honoured — that would put every
one of this machine's tools, including anything holding a credential, on the LAN
unauthenticated.

**The listener and the bridge share one set of server connections.** A stdio
server is spawned once; both doors dispatch to it, and a server that dropped its
session and reconnected is the same live one on both.

**A tool list change is announced.** The endpoint advertises
`tools/list_changed: true` and holds `GET /mcp` (`Accept: text/event-stream`) as
an SSE stream, sending `notifications/tools/list_changed` when the flattened list
really changes — a relist that found the same tools sends nothing. `GET` without
that `Accept` header, and `DELETE`, answer 405. `GET /healthz` reports
`{ ok, tools }`.

The edge01 endpoint this machine also dials stays `listChanged: false`: it is
stateless by design, so the client cannot be told when a grant changed. Three
things keep the tool set current without a restart: the 30-second re-list, the
`servers` frame the bridge sends after Settings saves a list, and a token
rotation — a rotated `dbt1` is re-authenticated immediately, because the old
connection still carries the previous credential.

## Revoking a machine

`Settings -> DragonByte -> Disconnect`. The bridge re-reads its revocation list on
its 15-second sweep and closes an already-open socket, so the tenant's tools go
away within about half a minute rather than when the machine happens to
reconnect.

## Requirements

Node.js **>= 22.5** (the global `WebSocket`, and `@modelcontextprotocol/client`).
The DSH Host provides its own runtime, so an installed bundle needs nothing on
the machine's `PATH`.

## Develop

```sh
npm ci
npm test
```

The tests cover the socket protocol, the credential file, the settings exchange,
the `/dragonbyte/status` route the panel reads (including the machine name it
renders), the local-entry registration the Host's tool runtime accepts, a
rotation and a withdrawn grant re-registering the tool set, the no-prompt exit
path, and how the pairing page URL is built. The pairing
endpoint, the Firebase token check and the device store live in the tenant-side
[`dsh-dragonbyte`](../dsh-dragonbyte) package, because they run on edge01.

## License

MIT
