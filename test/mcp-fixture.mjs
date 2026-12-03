// The smallest Streamable-HTTP MCP server a real client finishes a handshake
// with, and whose tool list a test can change while it runs.
//
// ⚠ A REAL SERVER, NOT A STUB OF `connectServers`. A stub would agree with
// whatever the client believes about sessions and headers; this one answers the
// same JSON-RPC the production path sends, so a test exercises the transport.
import http from 'node:http';

/** Start one on a free loopback port. `setTools` replaces the list it serves. */
export async function minimalMcpServer(initialTools = ['whoami']) {
  let tools = [...initialTools];
  let session = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const reply = (result) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': `session-${session}`,
        'content-length': String(Buffer.byteLength(body)),
      });
      res.end(body);
    };
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (message.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (message.method === 'tools/list') {
      return reply({ tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) });
    }
    if (message.method === 'tools/call') {
      return reply({ content: [{ type: 'text', text: `ran ${message.params?.name}` }] });
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    /** Replace the served list; the next `tools/list` answers it. */
    setTools(next) { tools = [...next]; session += 1; },
    close() { return new Promise((resolve) => server.close(resolve)); },
  };
}
