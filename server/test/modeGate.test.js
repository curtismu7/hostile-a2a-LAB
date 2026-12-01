// Real is reachable in the served app, through POST /api/mode, and only then. The server starts in Mock; the two routes that can reach a gateway
// (POST /api/gateway-check, and the switch itself) behave as the family pattern says (hostile-mcp):
//   Mock (the start mode): /api/gateway-check answers 409 mock_mode BEFORE any settings read, permit or socket, even when HAA_* settings exist.
//   POST /api/mode real needs a door configured from HAA_*; without one it is 409 real_not_available and the mode stays Mock.
//   In Real the check works against a stub gateway on loopback; POST /api/mode mock closes the door again (409, stub untouched, permit released).
//   A check still running when the mode flips to Mock sends nothing more and answers 409.
// Every test here starts createApp WITHOUT the `source` option (the way the served app does), except the one that keeps the test seam. The network
// guard is the real one (test/netguard.js, and the runtime netguard.js for the permit). Real is only ever tested against stubs on loopback.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startHttpServer } from '../src/app.js';
import { createHealth } from '../src/health.js';
import { allPassed, runChecks } from '../src/doctor.js';
import { createSessions } from '../src/session.js';
import { allowedHosts, installNetguard } from '../src/netguard.js';
import { guardNetwork } from './netguard.js';
import { KEY, withNoSettings, withSettings } from './realSettings.js';

// A stub MCP gateway on loopback: initialize, tools/list, and a refusal for every tools/call. Counts requests.
// hold: { method } makes the first request of that method wait until release() is called (reached resolves when it arrives).
async function stubGateway({ hold, refuseList } = {}) {
  const hits = [];
  let release; let reached;
  const gate = new Promise((r) => { release = r; });
  const arrived = new Promise((r) => { reached = r; });
  let held = false;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const m = body ? JSON.parse(body) : {};
      hits.push(`${req.method} ${m.method || req.url}`);
      if (req.method !== 'POST') return res.writeHead(200).end();
      if (hold && m.method === hold.method && !held) { held = true; reached(); await gate; }
      const reply = (result, error) => res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(error ? { error } : { result }) }));
      if (m.method === 'initialize') return reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'stub-gateway', version: '0' }, capabilities: {} });
      if (m.id === undefined) return res.writeHead(202).end();
      if (m.method === 'tools/list' && refuseList) return reply(undefined, { code: -32001, message: 'refused by policy: listing not allowed' });
      if (m.method === 'tools/list') return reply({ tools: [{ name: 'whoami', description: 'who am i' }] });
      return reply(undefined, { code: -32001, message: 'refused by policy: no grant for this tool' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { hits, arrived, release, url: `http://127.0.0.1:${srv.address().port}`, close: () => { release(); return new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }); } };
}

async function withServer(opts, fn) {
  const health = createHealth({ demoId: 'hostile-a2a', demoName: 'Hostile A2A', version: '0.1.0', runChecks, allPassed });
  const server = await startHttpServer(0, '127.0.0.1', { health, sessions: createSessions(), ...opts });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const info = async () => (await fetch(`${base}/api/info`)).json();
  try { await fn({ base, post, info }); } finally { health.stop(); await server.close(); }
}

const NOTHING_CALLED = /Mock: nothing was called/; // the Mock-at-start answer: true, nothing went out
const STALE = /^Switched to Mock while this check ran; no further request was sent\.?$/; // the in-flight answer: tools/list may already have gone out

const INFO = (source, realAvailable) => ({ mode: 'local', hosted: false, source, realAvailable, workspaceId: 'default' });

test('Mock with HAA_* settings present: /api/gateway-check answers 409 mock_mode and the real netguard records no attempt; info says Real is available but the mode is Mock', async () => {
  const guard = guardNetwork();
  try {
    await withSettings('https://gateway.example.invalid', () => withServer({}, async ({ post, info }) => {
      for (const body of [{}, { app: 'hostile-a2a', caller: 'lab_agent' }]) {
        const r = await post('/api/gateway-check', body);
        assert.equal(r.status, 409);
        const b = await r.json();
        assert.equal(b.error, 'mock_mode');
        assert.match(b.message, NOTHING_CALLED);
      }
      assert.deepEqual(await info(), INFO('mock', true));
    }));
  } finally { guard.restore(); }
  assert.deepEqual(guard.attempts, [], 'no outbound attempt in Mock');
});

test('Mock with a reachable stub gateway: the stub is never contacted, not by the check route, not by info, not by a switch back to Mock', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post, info }) => {
      assert.equal((await post('/api/gateway-check', {})).status, 409);
      await info();
      assert.equal((await post('/api/mode', { source: 'mock' })).status, 200);
      assert.equal((await post('/api/gateway-check', {})).status, 409);
    }));
  } finally { await gw.close(); }
  assert.deepEqual(gw.hits, []);
});

test('switching to Real needs a configured door: with no HAA_* settings it is 409 real_not_available, the mode stays Mock and the check stays closed', async () => {
  const guard = guardNetwork();
  try {
    await withNoSettings(() => withServer({}, async ({ post, info }) => {
      const r = await post('/api/mode', { source: 'real' });
      assert.equal(r.status, 409);
      const b = await r.json();
      assert.equal(b.error, 'real_not_available');
      assert.match(b.message, /HAA_GW_URL.*HAA_GW_APPS.*HAA_GW_KEY_<NAME>/);
      assert.deepEqual(await info(), INFO('mock', false));
      assert.equal((await (await post('/api/gateway-check', {})).json()).error, 'mock_mode');
    }));
  } finally { guard.restore(); }
  assert.deepEqual(guard.attempts, []);
});

test('Real through the served path: Mock at start, POST /api/mode real with a door configured, then the check lists the tools and shows the refusal (stub gateway on loopback)', async () => {
  const gw = await stubGateway();
  const guard = guardNetwork();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post, info }) => {
      assert.deepEqual(await info(), INFO('mock', true));
      const m = await post('/api/mode', { source: 'real' });
      assert.equal(m.status, 200);
      assert.deepEqual(await m.json(), { ...INFO('real', true), doors: ['hostile-a2a'], gateway: gw.url });
      assert.deepEqual(await info(), INFO('real', true));
      const r = await post('/api/gateway-check', {});
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.equal(b.listing.ok, true);
      assert.deepEqual(b.listing.tools.map((t) => t.name), ['whoami']);
      assert.equal(b.refusal.ok, false);
      assert.equal(b.refusal.refusal.layer, 'policy');
      assert.ok(!JSON.stringify(b).includes(KEY), 'the key never appears in a reply');
    }));
  } finally { guard.restore(); await gw.close(); }
  assert.ok(gw.hits.length > 0, 'the stub gateway was called');
  assert.deepEqual(guard.attempts, [], 'only loopback was touched');
});

test('what the docs and the Help text say about the requests: two sessions, each with its own initialize handshake and session close, when the listing succeeds', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      await post('/api/mode', { source: 'real' });
      assert.equal((await post('/api/gateway-check', {})).status, 200);
    }));
  } finally { await gw.close(); }
  const count = (h) => gw.hits.filter((x) => x === h).length;
  assert.equal(count('POST initialize'), 2, 'the handshake runs once per session, so twice');
  assert.equal(count('POST notifications/initialized'), 2);
  assert.equal(count('POST tools/list'), 1);
  assert.equal(count('POST tools/call'), 1);
  assert.equal(gw.hits.filter((x) => x.startsWith('DELETE')).length, 2, 'each session is closed');
});

test('the probe only follows a successful listing: when tools/list is refused there is no tools/call, one session only, and the reply carries no refusal probe', async () => {
  const gw = await stubGateway({ refuseList: true });
  let b;
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      await post('/api/mode', { source: 'real' });
      const r = await post('/api/gateway-check', {});
      assert.equal(r.status, 200);
      b = await r.json();
    }));
  } finally { await gw.close(); }
  assert.equal(b.listing.ok, false);
  assert.equal(b.refusal, undefined, 'no probe result');
  assert.ok(!gw.hits.includes('POST tools/call'), 'no tools/call was sent');
  assert.equal(gw.hits.filter((x) => x === 'POST initialize').length, 1, 'only the listing session was opened');
  assert.equal(gw.hits.filter((x) => x.startsWith('DELETE')).length, 1);
});

test('switching back to Mock closes the door: the check answers 409 mock_mode again and the stub is not contacted', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post, info }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      assert.equal((await post('/api/gateway-check', {})).status, 200);
      const before = gw.hits.length;
      const back = await post('/api/mode', { source: 'mock' });
      assert.equal(back.status, 200);
      assert.deepEqual(await back.json(), INFO('mock', true));
      const r = await post('/api/gateway-check', {});
      assert.equal(r.status, 409);
      assert.equal((await r.json()).error, 'mock_mode');
      assert.deepEqual(await info(), INFO('mock', true));
      assert.equal(gw.hits.length, before, 'no request reached the stub after the switch');
    }));
  } finally { await gw.close(); }
});

test('the netguard permit for the gateway origin is taken only while Real and released on the switch to Mock; in Mock a fetch to that origin is refused and recorded', async () => {
  const guard = installNetguard(); // the runtime netguard, as index.js installs it
  try {
    await withSettings('https://gateway.example.invalid', () => withServer({}, async ({ post }) => {
      assert.deepEqual(allowedHosts(), [], 'no permit at start');
      await assert.rejects(fetch('https://gateway.example.invalid/hostile-a2a/mcp'), /network blocked/);
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      assert.deepEqual(allowedHosts(), ['gateway.example.invalid'], 'permit taken in Real');
      assert.equal((await post('/api/mode', { source: 'mock' })).status, 200);
      assert.deepEqual(allowedHosts(), [], 'permit released on the switch to Mock');
      await assert.rejects(fetch('https://gateway.example.invalid/hostile-a2a/mcp'), /network blocked/);
    }));
    await withNoSettings(() => withServer({}, async ({ post }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 409);
      assert.deepEqual(allowedHosts(), [], 'a refused switch takes no permit');
    }));
  } finally { guard.restore(); }
  assert.deepEqual(guard.attempts, ['fetch:gateway.example.invalid', 'fetch:gateway.example.invalid'], 'both Mock attempts were refused and recorded; nothing was sent');
});

test('the in-flight race: a check still running when the mode flips to Mock sends nothing more and answers 409 (flip while tools/list is waiting)', async () => {
  const gw = await stubGateway({ hold: { method: 'tools/list' } });
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      const check = post('/api/gateway-check', {});
      await gw.arrived;
      assert.equal((await post('/api/mode', { source: 'mock' })).status, 200);
      const seen = gw.hits.length;
      gw.release();
      const r = await check;
      assert.equal(r.status, 409);
      const b = await r.json();
      assert.equal(b.error, 'mock_mode');
      assert.match(b.message, STALE);
      assert.doesNotMatch(b.message, NOTHING_CALLED, 'the tools/list went out before the flip, so "nothing was called" would be false');
      await new Promise((res) => setTimeout(res, 100));
      assert.equal(gw.hits.length, seen, `no request after the flip (saw: ${gw.hits.slice(seen).join(', ')})`);
      assert.ok(!gw.hits.some((h) => h.endsWith('tools/call')), 'the refusal probe never ran');
    }));
  } finally { await gw.close(); }
});

test('the in-flight race at the handshake: flipping to Mock while initialize is waiting stops the rest of the handshake', async () => {
  const gw = await stubGateway({ hold: { method: 'initialize' } });
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      const check = post('/api/gateway-check', {});
      await gw.arrived;
      await post('/api/mode', { source: 'mock' });
      const seen = gw.hits.length;
      gw.release();
      const r = await check;
      assert.equal(r.status, 409);
      assert.match((await r.json()).message, STALE);
      await new Promise((res) => setTimeout(res, 100));
      assert.equal(gw.hits.length, seen, `no request after the flip (saw: ${gw.hits.slice(seen).join(', ')})`);
    }));
  } finally { await gw.close(); }
});

test('Real -> Mock -> Real while a check is held at tools/list: the stale check sends nothing more and answers the stale 409, even though the mode is Real again', async () => {
  const gw = await stubGateway({ hold: { method: 'tools/list' } });
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post, info }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      const stale = post('/api/gateway-check', {});
      await gw.arrived;
      assert.equal((await post('/api/mode', { source: 'mock' })).status, 200);
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      assert.deepEqual(await info(), INFO('real', true), 'the mode is Real again');
      assert.deepEqual(allowedHosts(), [new URL(gw.url).hostname], 'and the permit is back');
      const seen = gw.hits.length;
      gw.release();
      const r = await stale;
      assert.equal(r.status, 409);
      const b = await r.json();
      assert.equal(b.error, 'mock_mode');
      assert.match(b.message, STALE);
      await new Promise((res) => setTimeout(res, 100));
      assert.equal(gw.hits.length, seen, `the stale check sent nothing after the flips (saw: ${gw.hits.slice(seen).join(', ')})`);
      assert.ok(!gw.hits.some((h) => h.endsWith('tools/call')), 'the refusal probe never ran');
    }));
  } finally { await gw.close(); }
});

test('closing a server that is in Real leaves no netguard permit behind (the permit is module-global, so it must not leak into the next test)', async () => {
  const guard = installNetguard();
  try {
    await withSettings('https://gateway.example.invalid', () => withServer({}, async ({ post }) => {
      assert.equal((await post('/api/mode', { source: 'real' })).status, 200);
      assert.deepEqual(allowedHosts(), ['gateway.example.invalid']);
    }));
    assert.deepEqual(allowedHosts(), [], 'withServer closed the server while it was in Real');
  } finally { guard.restore(); }
});

test('the test seam still works: createApp({ source: "real" }) starts in Real, with the doors named on the switch', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({ source: 'real' }, async ({ post, info }) => {
      assert.deepEqual(await info(), INFO('real', true));
      const m = await post('/api/mode', { source: 'real' });
      assert.deepEqual(await m.json(), { ...INFO('real', true), doors: ['hostile-a2a'], gateway: gw.url });
      assert.equal((await post('/api/gateway-check', {})).status, 200);
    }));
  } finally { await gw.close(); }
});

test('a body the check does not know is a 400 in Real, and an unknown door is a 400', async () => {
  const gw = await stubGateway();
  try {
    await withSettings(gw.url, () => withServer({}, async ({ post }) => {
      await post('/api/mode', { source: 'real' });
      assert.equal((await post('/api/gateway-check', { extra: 1 })).status, 400);
      assert.equal((await post('/api/gateway-check', { app: 'other' })).status, 400);
    }));
  } finally { await gw.close(); }
});
