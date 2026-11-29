// The two routes that can reach a gateway (POST /api/mode real, POST /api/gateway-check) are gated by the run mode: in Mock they answer 409
// mock_mode before any settings are read or any socket is opened, even when HAA_* settings exist. In the real mode (only a test starts it:
// createApp({ source: 'real' })) they work as before, against a stub gateway on loopback.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startHttpServer } from '../src/app.js';
import { createHealth } from '../src/health.js';
import { allPassed, runChecks } from '../src/doctor.js';
import { createSessions } from '../src/session.js';
import { guardNetwork } from './netguard.js';

const KEY = 'test-agent-key-not-a-secret';

// Real-looking settings in the environment, restored afterwards; the settings file is pointed at nothing.
async function withSettings(url, fn) {
  const saved = {};
  for (const k of Object.keys(process.env)) if (k.startsWith('HAA_') || k === 'STANDALONE_ENV') { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { STANDALONE_ENV: '/nonexistent/hostile-a2a-gate.env', HAA_GW_URL: url, HAA_GW_APPS: 'hostile-a2a', HAA_GW_KEY_LAB_AGENT: KEY });
  try { return await fn(); } finally {
    for (const k of Object.keys(process.env)) if (k.startsWith('HAA_') || k === 'STANDALONE_ENV') delete process.env[k];
    Object.assign(process.env, saved);
  }
}

// A stub MCP gateway on loopback: initialize, tools/list, and a refusal for every tools/call. Counts requests.
async function stubGateway() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      if (req.method !== 'POST') return res.writeHead(200).end();
      const m = JSON.parse(body || '{}');
      const reply = (result, error) => res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(error ? { error } : { result }) }));
      if (m.method === 'initialize') return reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'stub-gateway', version: '0' }, capabilities: {} });
      if (m.id === undefined) return res.writeHead(202).end();
      if (m.method === 'tools/list') return reply({ tools: [{ name: 'whoami', description: 'who am i' }] });
      return reply(undefined, { code: -32001, message: 'refused by policy: no grant for this tool' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { hits, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}

async function withServer(opts, fn) {
  const health = createHealth({ demoId: 'hostile-a2a', demoName: 'Hostile A2A', version: '0.1.0', runChecks, allPassed });
  const server = await startHttpServer(0, '127.0.0.1', { health, sessions: createSessions(), ...opts });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try { await fn({ base, post }); } finally { health.stop(); await server.close(); }
}

test('Mock with gateway settings present: /api/mode real and /api/gateway-check answer 409 mock_mode and the real netguard records no attempt', async () => {
  const guard = guardNetwork();
  try {
    await withSettings('https://gateway.example.invalid', () => withServer({}, async ({ base, post }) => {
      for (const [path, body] of [['/api/mode', { source: 'real' }], ['/api/gateway-check', {}], ['/api/gateway-check', { app: 'hostile-a2a', caller: 'lab_agent' }]]) {
        const r = await post(path, body);
        assert.equal(r.status, 409, path);
        assert.equal((await r.json()).error, 'mock_mode', path);
      }
      assert.deepEqual(await (await fetch(`${base}/api/info`)).json(), { mode: 'local', hosted: false, source: 'mock', realAvailable: false, workspaceId: 'default' });
    }));
  } finally { guard.restore(); }
  assert.deepEqual(guard.attempts, [], 'no outbound attempt in Mock');
});

test('Mock with a reachable stub gateway: the stub is never contacted', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 409);
      assert.equal((await post('/api/gateway-check', {})).status, 409);
    }));
  } finally { await gw.close(); }
  assert.deepEqual(gw.hits, []);
});

test('real mode (test-only source option): /api/mode real answers with the doors and /api/gateway-check lists the tools and shows the refusal', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({ source: 'real' }, async ({ base, post }) => {
      assert.equal((await (await fetch(`${base}/api/info`)).json()).realAvailable, true);
      const m = await post('/api/mode', { source: 'real' });
      assert.equal(m.status, 200);
      assert.deepEqual(await m.json(), { mode: 'local', hosted: false, source: 'real', realAvailable: true, workspaceId: 'default', doors: ['hostile-a2a'], gateway: gw.url });
      const r = await post('/api/gateway-check', {});
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.equal(b.listing.ok, true);
      assert.deepEqual(b.listing.tools.map((t) => t.name), ['whoami']);
      assert.equal(b.refusal.ok, false);
      assert.equal(b.refusal.refusal.layer, 'policy');
      assert.ok(!JSON.stringify(b).includes(KEY), 'the key never appears in a reply');
    }));
  } finally { await gw.close(); }
  assert.ok(gw.hits.length > 0, 'the stub gateway was called');
});
