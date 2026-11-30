// The RUNTIME netguard (server/src/netguard.js, the one index.js installs), not the test-only guard in test/netguard.js: what it refuses with no
// permit, what a permit for one gateway host name lets through (any port on that name, nothing else), and that the permit is gone when the mode
// flips to Mock. The permitted name resolves to loopback through a stub resolver installed BEFORE the guard, so nothing here leaves this machine.
// Scope of the guard, stated precisely: fetch, TCP/TLS sockets (net.connect, net.createConnection, Socket#connect) and dns.lookup. It does not
// wrap dns.resolve* / dns.promises or dgram, and this file does not claim it does.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import test from 'node:test';
import tls from 'node:tls';
import { startHttpServer } from '../src/app.js';
import { createHealth } from '../src/health.js';
import { allPassed, runChecks } from '../src/doctor.js';
import { createSessions } from '../src/session.js';
import { allowedHosts, installNetguard, setAllowedOrigins } from '../src/netguard.js';
import { withSettings } from './realSettings.js';

const GW = 'gateway.example.invalid';
const PERMIT = `https://${GW}`;

// Run `body` with the runtime guard installed over a stub resolver that maps the permitted name to loopback, and a loopback TCP server.
async function withGuard(body) {
  const realLookup = dns.lookup;
  dns.lookup = (host, opts, cb) => { // installed first, so the guard wraps it; any other name would fail loudly rather than reach a resolver
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (net.isIP(host)) return realLookup.call(dns, host, opts, cb);
    if (host !== GW) return cb(Object.assign(new Error(`stub resolver: no answer for ${host}`), { code: 'ENOTFOUND' }));
    return opts?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
  };
  const srv = http.createServer((_q, res) => res.end('ok'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const guard = installNetguard();
  try { await body({ guard, port: srv.address().port }); } finally {
    guard.restore();
    dns.lookup = realLookup;
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  }
}

// What an attempt ends in: the synchronous throw, a rejection, or the socket / request 'error' event; null when it got through.
const outcome = (fn) => new Promise((resolve) => {
  let r;
  try { r = fn(); } catch (e) { return resolve(e); }
  if (r && typeof r.then === 'function') return r.then(() => resolve(null), resolve);
  if (r && typeof r.once === 'function') {
    r.once('error', resolve);
    r.once('connect', () => { r.destroy(); resolve(null); });
    r.once('response', (res) => { res.resume(); resolve(null); });
    return undefined;
  }
  return resolve(null);
});
const blockedErr = (e) => e instanceof Error && /network blocked/.test(e.message);
const lookupOutcome = (host) => new Promise((resolve) => dns.lookup(host, (err, addr) => resolve(err ?? addr)));

test('runtime guard, no permit: fetch, http.get, https.get, tls.connect, net.connect by name and by IP, and ::ffff:127.0.0.1 are all refused and recorded', async () => {
  await withGuard(async ({ guard, port }) => {
    assert.deepEqual(allowedHosts(), []);
    const cases = [
      ['fetch', () => fetch(`https://${GW}/mcp`), `fetch:${GW}`],
      ['http.get', () => http.get(`http://${GW}:${port}/`), `socket:${GW}`],
      ['https.get', () => https.get(`https://${GW}:${port}/`), `socket:${GW}`],
      ['tls.connect', () => tls.connect({ host: GW, port }), `socket:${GW}`],
      ['net.connect by name', () => net.connect({ host: GW, port }), `socket:${GW}`],
      ['net.connect by IP', () => net.connect(port, '203.0.113.9'), 'socket:203.0.113.9'],
      ['net.connect to ::ffff:127.0.0.1', () => net.connect(port, '::ffff:127.0.0.1'), 'socket:::ffff:127.0.0.1'],
    ];
    for (const [name, fn, record] of cases) {
      const before = guard.attempts.length;
      const err = await outcome(fn);
      assert.ok(blockedErr(err), `${name} was refused (got ${err})`);
      assert.deepEqual(guard.attempts.slice(before), [record], `${name} was recorded`);
    }
    // The ::ffff: form through fetch: the URL parser rewrites it to hex, which is not loopback either, so it is refused too.
    const before = guard.attempts.length;
    assert.ok(blockedErr(await outcome(() => fetch(`http://[::ffff:127.0.0.1]:${port}/`))), 'fetch to ::ffff:127.0.0.1 was refused');
    assert.equal(guard.attempts.length, before + 1);
    assert.ok(blockedErr(await lookupOutcome(GW)), 'dns.lookup of a name with no permit is refused');
    assert.equal(guard.attempts.at(-1), `dns:${GW}`);
  });
});

test('runtime guard, with a permit for one host name: the socket and dns.lookup paths pass for that name (any port); a subdomain, a userinfo trick, a trailing-dot name and another name stay refused', async () => {
  await withGuard(async ({ guard, port }) => {
    setAllowedOrigins([PERMIT]);
    assert.deepEqual(allowedHosts(), [GW]);

    // Passes: the name resolves (stub) to loopback, so the connection really opens, and dns.lookup answers.
    assert.equal(await outcome(() => net.connect({ host: GW, port })), null, 'net.connect to the permitted name passes');
    assert.equal(await outcome(() => http.get(`http://${GW}:${port}/`)), null, 'http.get to the permitted name passes');
    assert.equal(await lookupOutcome(GW), '127.0.0.1', 'dns.lookup of the permitted name passes');
    const tlsErr = await outcome(() => tls.connect({ host: GW, port, rejectUnauthorized: false }));
    assert.ok(!blockedErr(tlsErr), `tls.connect to the permitted name gets past the guard (it fails the handshake against a plain-HTTP server: ${tlsErr?.code ?? tlsErr})`);
    assert.equal(await outcome(() => fetch(`http://${GW}:${port}/`)), null, 'fetch to the permitted name passes');
    assert.deepEqual(guard.attempts, [], 'nothing was refused so far');

    // Stays refused.
    const refused = [
      ['a subdomain', () => net.connect({ host: `a.${GW}`, port }), `socket:a.${GW}`],
      ['a trailing-dot name', () => net.connect({ host: `${GW}.`, port }), `socket:${GW}.`],
      ['a different name', () => net.connect({ host: 'other.example.invalid', port }), 'socket:other.example.invalid'],
      ['a userinfo trick through fetch', () => fetch(`https://${GW}@a.example.invalid/`), 'fetch:a.example.invalid'],
      ['a userinfo trick through http.get', () => http.get(`http://${GW}@a.example.invalid:${port}/`), 'socket:a.example.invalid'],
      ['a subdomain through fetch', () => fetch(`https://a.${GW}/`), `fetch:a.${GW}`],
      ['a trailing-dot name through fetch', () => fetch(`https://${GW}./`), `fetch:${GW}.`],
    ];
    for (const [name, fn, record] of refused) {
      const before = guard.attempts.length;
      const err = await outcome(fn);
      assert.ok(blockedErr(err), `${name} is refused (got ${err})`);
      assert.deepEqual(guard.attempts.slice(before), [record], `${name} is recorded`);
    }
    for (const h of [`a.${GW}`, `${GW}.`, 'other.example.invalid']) assert.ok(blockedErr(await lookupOutcome(h)), `dns.lookup of ${h} is refused`);
  });
});

test('runtime guard: the permit is cleared on the switch to Mock before the reply, and when the server is closed', async () => {
  await withGuard(async () => {
    await withSettings(PERMIT, async () => {
      const health = createHealth({ demoId: 'hostile-a2a', demoName: 'Hostile A2A', version: '0.1.0', runChecks, allPassed });
      const server = await startHttpServer(0, '127.0.0.1', { health, sessions: createSessions() });
      const post = (source) => fetch(`http://127.0.0.1:${server.port}/api/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source }) });
      try {
        assert.deepEqual(allowedHosts(), []);
        assert.equal((await post('real')).status, 200);
        assert.deepEqual(allowedHosts(), [GW]);
        assert.equal((await post('mock')).status, 200);
        assert.deepEqual(allowedHosts(), [], 'the permit is gone by the time the switch to Mock is answered');
        assert.ok(blockedErr(await outcome(() => net.connect({ host: GW, port: 9 }))), 'and the name is refused again');
        assert.equal((await post('real')).status, 200);
        assert.deepEqual(allowedHosts(), [GW]);
      } finally { health.stop(); await server.close(); }
      assert.deepEqual(allowedHosts(), [], 'closing the server while in Real leaves no permit behind (the permit is module-global)');
    });
  });
});
