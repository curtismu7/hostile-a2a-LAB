// Runtime netguard (the family pattern, from agent-registry-demo's netguard.js, trimmed to what this lab can reach): every non-loopback
// fetch, TCP/TLS socket connect and dns.lookup is refused and recorded, EXCEPT the one gateway host name (any port) the Real mode has been permitted.
// It does not wrap dns.resolve*, dns.promises or dgram.
// The permit is empty at start and in Mock; app.js sets it when the visitor switches to Real (with a configured door) and clears it
// on the switch back to Mock. It is a second wall behind the 409 mock_mode gate, not the first: in Mock nothing calls out at all.
import dns from 'node:dns';
import net from 'node:net';
import { isLoopbackHost } from './safety.js';

let active = null;
let allowed = new Set(); // hostnames of the permitted gateway origins

export function setAllowedOrigins(origins) {
  allowed = new Set();
  for (const o of origins ?? []) { try { allowed.add(new URL(o).hostname); } catch { /* not a URL: not permitted */ } }
}
export const allowedHosts = () => [...allowed];
const ok = (host) => isLoopbackHost(host) || allowed.has(host);

export function installNetguard() {
  if (active) return active;
  const attempts = [];
  const real = { connect: net.Socket.prototype.connect, netConnect: net.connect, createConnection: net.createConnection, lookup: dns.lookup, fetch: globalThis.fetch };
  const hostOf = (rawArgs) => {
    const args = Array.isArray(rawArgs[0]) ? rawArgs[0] : rawArgs; // net.connect hands socket.connect() a normalized array
    const a = args[0];
    if (a && typeof a === 'object') return a.path ? 'unix-socket' : (a.host || 'localhost');
    if (typeof a === 'string' && Number.isNaN(Number(a))) return 'unix-socket';
    return typeof args[1] === 'string' ? args[1] : 'localhost';
  };
  const blocked = (kind, host) => { attempts.push(`${kind}:${host}`); return new Error(`network blocked: ${host}`); };
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const host = hostOf(args);
    if (!ok(host)) throw blocked('socket', host);
    return real.connect.apply(this, args);
  };
  const factory = (fn) => function guardedFactory(...args) {
    const host = hostOf(args);
    if (!ok(host)) throw blocked('socket', host);
    return fn.apply(net, args);
  };
  net.connect = factory(real.netConnect);
  net.createConnection = factory(real.createConnection);
  dns.lookup = function guardedLookup(host, ...rest) {
    // An IP literal or the wildcard bind address needs no resolver (listen() looks its bind address up), and connecting to a
    // non-permitted one is refused by the socket guard above.
    if (!ok(host) && !net.isIP(host)) {
      const err = blocked('dns', host);
      const cb = rest.find((r) => typeof r === 'function');
      return cb?.(err);
    }
    return real.lookup.call(dns, host, ...rest);
  };
  globalThis.fetch = async function guardedFetch(input, init) {
    const { hostname } = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!ok(hostname)) throw blocked('fetch', hostname);
    return real.fetch(input, init);
  };
  active = {
    attempts,
    restore() {
      net.Socket.prototype.connect = real.connect; net.connect = real.netConnect; net.createConnection = real.createConnection;
      dns.lookup = real.lookup; globalThis.fetch = real.fetch;
      allowed = new Set();
      active = null;
    },
  };
  return active;
}
