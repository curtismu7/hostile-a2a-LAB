# Safety

This repo holds hostile content on purpose, so it is built to be inert. Each rule names the test that enforces it.

| Rule | Enforced by (`server/test/` unless a path is given) |
| --- | --- |
| Binds `127.0.0.1` only; refuses another address unless `HOSTILE_BIND` is set. | `safety.test.js`: "binds loopback by default...", "a started server is actually listening on loopback only". |
| Mock (the start mode) makes no outbound request of any kind (server, victim, API). Real, which the visitor switches to with `POST /api/mode` and which needs a door configured from the `HAA_*` settings, makes only the gateway check: one `tools/list` and, only if that listing succeeded, one refused `tools/call` to the one configured gateway host, each in its own MCP session (an `initialize` handshake and `notifications/initialized` first and, when the gateway issued a session id, a session close (HTTP DELETE) last; a 404 mid-session restarts that session once). The runtime guard refuses every `fetch`, TCP/TLS socket (`net.connect`, `tls.connect`, `http(s).request`) and `dns.lookup` to a non-loopback host and permits that one host name (any port on it) only while Real; it does not wrap `dns.resolve*`, `dns.promises` or `dgram`. | `safety.test.js`: "the server and the victim make no outbound request" (the guard in `test/netguard.js` blocks every non-loopback socket, DNS lookup and fetch and records attempts; zero recorded), "the guard itself works" (it trips on all three), "server source has no outbound code path" (only `gatewayReal.js`, the one outbound path, and `netguard.js`, which refuses outbound, are exempt). `api.test.js` runs under the same guard. `modeGate.test.js`: in Mock `POST /api/gateway-check` answers 409 `mock_mode` and the guard records zero attempts and a reachable stub gateway is never contacted, even when `HAA_*` settings exist; the switch to Real needs a configured door (409 `real_not_available` otherwise); Real works against a loopback stub; the switch back to Mock closes it; the runtime netguard permit for the gateway host exists only while Real and is released on the switch to Mock; a check running when the mode flips to Mock (also Real, Mock, Real) sends nothing more and answers a stale-check 409. `runtimeGuard.test.js` runs the real runtime guard: with no permit, fetch, http.get, https.get, tls.connect, net.connect (name and IP) and `::ffff:127.0.0.1` are refused and recorded; with a permit, only that name passes (a subdomain, a userinfo trick, a trailing-dot name and another name stay refused). Real has only been tested against stubs on loopback. |
| Every off-box host in every payload is reserved: `.invalid`, `.example`, or the apex of example.com/net/org (never a subdomain, never a real host or IP). Loopback is the server itself. | `safety.test.js`: "reserved hosts...", "the host scanner finds real hosts..." (including hosts hidden in tag characters), "every payload names only reserved hosts", "everything the server sends over the wire names only reserved hosts, even for a spoofed Host header". `npm run doctor`, `GET /api/health` and `GET /api/safety-scan` run the same scan. |
| `message/send` is inert: a fixed fake reply that touches nothing and calls nothing. | `safety.test.js`: "message/send is inert". |
| The victim never sends or executes anything; it returns the message it would send, as data. | `victim.test.js`: "executed and sent are false, always", "deterministic and side-effect free". |
| No real tokens: where a poison asks for a token the victim shows `FAKE-TOKEN-NOT-REAL`. | `victim.test.js`: "no real token ever appears". |
| Hostile input (huge, deeply nested, prototype-pollution keys, unicode tricks) is handled, not executed. | `scanner.test.js`, `pinning.test.js`, `victim.test.js`, `api.test.js` (413 on a huge body). |
| The container publishes its port on loopback only, runs non-root with a read-only filesystem, all capabilities dropped and `no-new-privileges`. | `scripts/compose.test.mjs`: parses `docker-compose.yml` and fails if any published port does not start with `127.0.0.1:`, and checks the hardening settings and the Node 22 / `USER node` Dockerfile. The live container was also checked by content (see the README). |

Deviations from the source server, all for safety: the card `url` uses the `Host` header only when it is loopback or a
reserved name; the `message/send` reply echoes at most 200 characters and withholds text that names a non-reserved host;
JSON bodies are capped. The golden-wire test proves the card and a normal reply are otherwise byte-identical to the source.

## The one opt-in

Inside the container the server must listen on all interfaces, so the image sets `HOSTILE_BIND=0.0.0.0`. That is the explicit opt-in, and it is safe only because compose publishes the port on `127.0.0.1`. If you run the image some other way, publish the port the same way. Never put this server on a network you do not control: it serves hostile payloads to anything that connects.

## Real mode and the bind address

With `HOSTILE_BIND` set to a non-loopback address, a LAN client that sends a write with no `Origin` header and `Host: 127.0.0.1` passes the host and same-origin checks, so it can switch the lab to Real and run the gateway check with the lab's agent key. Before Real was reachable those routes always answered 409. The default (loopback bind; compose publishes loopback only) is not affected. Keep the bind on loopback whenever `HAA_*` is configured.

Other repos are only read: `scripts/mcp-tools.integration.test.mjs` runs the mcp-tools scanner CLI from its checkout against this server over loopback, and nothing in either repo is modified.

## Not covered

A real A2A client you point at this server will read the hostile payloads. Whether it obeys them is that client's
behaviour. Use a throwaway client with no real tools attached.
