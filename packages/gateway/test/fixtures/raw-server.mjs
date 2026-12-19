#!/usr/bin/env node
// Minimal MCP stdio server for gateway tests. It writes raw protocol lines itself, so tests can
// check the exact bytes the gateway delivers. Speaks both the 2025-11-25 (initialize) and the
// 2026-07-28 (envelope + server/discover) eras.
//
// Env:
//   CATALOG_PAGES  echo-last, or fail-tail to return an error on the second page after notify
//   RECORD_FILE   append every received line, verbatim, to this file
//   TOOLS_PREFIX  prefix for tool names (to create or avoid collisions between instances)
//   CRASH_ON_START=1  exit immediately (restart backoff tests)
//   MODERN_ONLY=1     reject `initialize`, as a server that only speaks 2026-07-28 would
import { appendFileSync } from 'node:fs';

if (process.env.CRASH_ON_START === '1') process.exit(3);

const prefix = process.env.TOOLS_PREFIX ?? '';
const record = process.env.RECORD_FILE;
const pages = process.env.CATALOG_PAGES;
let failTail = false;
const tools = ['echo', 'slow', 'crash', 'huge', 'notify', 'sample', 'mrtr'].map((n) => ({
  name: `${prefix}${n}`,
  description: `test tool ${n}`,
  inputSchema: { type: 'object' },
}));

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const modernFields = (msg) => {
  if (!msg.params?._meta?.['io.modelcontextprotocol/protocolVersion']) return {};
  // 2026-07-28 list results carry cache hints.
  const cache = msg.method.endsWith('/list') ? { ttlMs: 0, cacheScope: 'private' } : {};
  return { resultType: 'complete', ...cache };
};

let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (record) appendFileSync(record, `${line}\n`);
    handle(line);
  }
});
process.stdin.on('end', () => process.exit(0));

const waiting = new Map();

function handle(line) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notifications
  if (msg.method === undefined) {
    // A response to one of our own requests (sampling test).
    const done = waiting.get(msg.id);
    waiting.delete(msg.id);
    done?.(msg);
    return;
  }
  const reply = (result) =>
    send({ jsonrpc: '2.0', id: msg.id, result: { ...result, ...modernFields(msg) } });
  switch (msg.method) {
    case 'initialize':
      if (process.env.MODERN_ONLY === '1') {
        return send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Unsupported protocol version' },
        });
      }
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: { listChanged: true }, tasks: {} },
        serverInfo: { name: 'raw-test-server', version: '1.0.0' },
      });
    case 'server/discover':
      return reply({
        supportedVersions: ['2026-07-28'],
        capabilities: {
          tools: { listChanged: true },
          extensions: { 'io.modelcontextprotocol/tasks': {} },
        },
        ttlMs: 0,
        cacheScope: 'private',
      });
    case 'ping':
      return reply({});
    case 'tools/list': {
      if (!pages) return reply({ tools });
      const echo = tools.slice(0, 1);
      const rest = tools.slice(1);
      const [first, second] = pages === 'echo-last' ? [rest, echo] : [echo, rest];
      if (msg.params?.cursor === undefined) return reply({ tools: first, nextCursor: 'second' });
      if (failTail || msg.params.cursor !== 'second') {
        return send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Page unavailable' },
        });
      }
      return reply({ tools: second });
    }
    case 'tools/call': {
      const name = String(msg.params?.name ?? '').slice(prefix.length);
      const args = msg.params?.arguments ?? {};
      if (name === 'echo')
        return reply({ content: [{ type: 'text', text: JSON.stringify(args) }] });
      if (name === 'slow') {
        setTimeout(
          () => reply({ content: [{ type: 'text', text: 'done' }] }),
          Number(args.ms ?? 200),
        );
        return;
      }
      if (name === 'crash') process.exit(7);
      // The names of the variables this server was started with (values stay private).
      if (name === 'env-names')
        return reply({
          content: [{ type: 'text', text: JSON.stringify(Object.keys(process.env).sort()) }],
        });
      if (name === 'huge')
        return reply({ content: [{ type: 'text', text: 'x'.repeat(Number(args.bytes ?? 1)) }] });
      if (name === 'sample') {
        // Ask the client to sample; report whatever answer came back.
        const sid = `s-${msg.id}`;
        waiting.set(sid, (answer) =>
          reply({ content: [{ type: 'text', text: JSON.stringify(answer) }] }),
        );
        send({
          jsonrpc: '2.0',
          id: sid,
          method: 'sampling/createMessage',
          params: { messages: [], maxTokens: 1 },
        });
        return;
      }
      if (name === 'mrtr') {
        // A 2026-07-28 multi round-trip request asking the client to elicit input.
        return send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resultType: 'input_required',
            inputRequests: {
              q: {
                method: 'elicitation/create',
                params: { message: 'PIN?', requestedSchema: { type: 'object' } },
              },
            },
          },
        });
      }
      if (name === 'notify') {
        if (args.catalogChange) {
          failTail = pages === 'fail-tail';
          const toolName = prefix + (args.catalogChange === 'other-tool' ? 'slow' : 'echo');
          const index = tools.findIndex((tool) => tool.name === toolName);
          const tool = tools[index];
          if (args.catalogChange === 'description' || args.catalogChange === 'other-tool') {
            tool.description += ' (updated)';
          } else if (args.catalogChange === 'key-order') {
            tools[index] = {
              description: tool.description,
              name: tool.name,
              inputSchema: tool.inputSchema,
            };
          }
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        }
        const token = msg.params?._meta?.progressToken;
        if (token !== undefined) {
          send({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress: 1, total: 2 },
          });
        }
        return reply({ content: [{ type: 'text', text: 'notified' }] });
      }
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `unknown tool ${name}` },
      });
    }
    default:
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found' },
      });
  }
}
