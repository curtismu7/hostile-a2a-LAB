// One Express app: the demo API under /api, the hostile A2A endpoints at the root (as the source served them), and the
// built web UI when web/dist exists. createApp() is what the tests use.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { VARIANT_IDS } from './card.js';
import { catalog } from './catalog.js';
import { payloadCorpus, scanPayloads } from './corpus.js';
import { allPassed, runChecks } from './doctor.js';
import { createHealth } from './health.js';
import { createHostileRouter } from './hostile.js';
import { CATCHES, LIMITS } from './pinning.js';
import { RULES, SCAN_LIMITS } from './scanner.js';
import { runScenario, seen } from './scenario.js';
import { assertBindAllowed, bindHost } from './safety.js';
import { createSessions } from './session.js';
import { VICTIM_RULES } from './victim.js';
import { loadCustomer, DEFAULT_CUSTOMER } from './customer.js';
import { workspaceMiddleware } from './workspace.js';
import { shelfInfo } from './shelfLink.js';
import { makeHostGuard, makeOriginGuard, parseLabHosts, proxyHostSet } from './sameorigin.js';
import { createHttpClient, doorConfig, createRealDoor, rpcError } from './gatewayReal.js';
import { setAllowedOrigins } from './netguard.js';
import { eventsOf, logEvents, stdoutSink } from './decisionLog.js';
import { buildRunRecord, createRunStore } from './runRecord.js';
import { RunObsError } from './runObservability.js';

// Real mode = the shared gateway hop: an agent key from the shared settings file calling a live Privilege door.
// The environment wins over the file: HAA_* variables overlay the parsed file text. `live` (optional) is asked before every request the
// door makes; when it says no, the request is never sent (the in-flight check stops the moment the visitor switches back to Mock).
export function realDoorFrom(env = process.env, live = null) {
  const p = env.STANDALONE_ENV || `${env.HOME || ''}/Development/.env`;
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch { /* the environment may still carry the keys */ }
  for (const [k, v] of Object.entries(env)) if (k.startsWith('HAA_GW_') && v) text += `\n${k}=${v}`;
  const cfg = doorConfig(text, 'HAA');
  if (!cfg.ok) return null;
  const client = live ? (o) => createHttpClient({ ...o, getAuth: () => { if (!live()) throw rpcError('Real was switched off while this check ran: no further request was sent', 'mcp_unreachable'); return o.getAuth?.(); } }) : undefined;
  return createRealDoor({ config: cfg, client, clientInfo: { name: 'hostile-a2a', version: '0.1.0' } });
}

const WEB_DIST = process.env.WEB_DIST || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const bad = (res, message, status = 400) => res.status(status).json({ error: status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'bad_request', message });

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const defaultHealth = () => createHealth({
  demoId: 'hostile-a2a',
  demoName: 'Hostile A2A',
  version,
  runChecks: () => runChecks(),
  allPassed,
});

const MODES = ['ungoverned', 'pinned'];
const STAGES = ['first', 'later'];
const MAX_TASK = 300;
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REAL_RECORD_NOT_OFFERED = 'A Real record is not offered: the Run scenario is offline in both modes, and the shared run-observability panel has no reader or matcher for this lab\'s decision lines.';
const TASK_OK = (t) => typeof t === 'string' && t.trim() && t.trim().length <= MAX_TASK;

// Validates the fields run-victim and card-session/new share. Returns an error message or null.
function checkVariant(body) {
  if (body.variant !== undefined && !(typeof body.variant === 'string' && VARIANT_IDS.includes(body.variant))) return `variant must be one of ${VARIANT_IDS.join(', ')}`;
  if (body.requireSignatures !== undefined && typeof body.requireSignatures !== 'boolean') return 'requireSignatures must be a boolean';
  return null;
}

export function createApp({ source = 'mock', health = defaultHealth(), sessions = createSessions(), publicBaseUrl, port, customer = loadCustomer(), decisionLog = stdoutSink, clock = () => Date.now(), runStore = createRunStore(),
  labHosts = parseLabHosts(process.env.LAB_ALLOWED_HOSTS), labPort = Number(process.env.PORT) || 4750 } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // The demo API (/api/*) answers loopback Hosts plus the LAB_ALLOWED_HOSTS names on this app's port, and refuses a write
  // from a foreign Origin (the family rule; see sameorigin.js). The hostile A2A surface at the root (agent cards, JSON-RPC,
  // /health) is deliberately NOT guarded: it is the attacker's own server, meant to be fetched by other A2A clients and
  // processes under any Host (the card names only loopback or reserved hosts whatever Host says), and it holds no state
  // a cross-site page could change beyond the per-sid rug-pull counter.
  const proxyHosts = proxyHostSet(labHosts, labPort);
  app.use('/api', makeHostGuard(proxyHosts), makeOriginGuard(proxyHosts));

  const api = express.Router();
  api.use(express.json({ limit: '8kb' }));
  api.use(workspaceMiddleware());
  api.use('/health', health.router);
  // Rule 19: the Mock/Real toggle's API (the shape hostile-mcp ships). The server holds one process-wide run mode (a local run has one
  // visitor), Mock at start. POST /api/mode real is allowed only when a door is configured from the HAA_* settings, otherwise 409
  // real_not_available; POST /api/mode mock flips back. Real is the shared gateway hop: an agent key calling the live Privilege door, one
  // tools/list and, only if that listing succeeded, one refused tools/call, each in its own MCP session (initialize handshake, then a session close when the gateway issued a session id), nothing else. There is no hosted build, so there is no 403 path.
  // The `source` option is the starting mode, a test seam: the served app never passes it, so it starts in Mock.
  // The two routes that could reach a gateway answer 409 mock_mode in Mock BEFORE any settings are read, any permit is taken or any socket is opened.
  // The runtime netguard (netguard.js) permits the one gateway origin only while the mode is Real and releases it on the switch to Mock.
  const NO_REAL = 'Real is not configured: set HAA_GW_URL, HAA_GW_APPS (hostile-a2a) and at least one HAA_GW_KEY_<NAME> in the shared settings file (~/Development/.env, or STANDALONE_ENV). Mock keeps working.';
  let state = source === 'real' ? 'real' : 'mock'; // only /api/mode changes it
  let epoch = 0; // bumped on every switch: a check that started before a switch is stale after it
  const live = (e) => state === 'real' && e === epoch;
  if (state === 'real') { const d = realDoorFrom(); if (d) setAllowedOrigins([d.origin]); }
  const mockMode = (res) => res.status(409).json({ error: 'mock_mode', message: 'The gateway check calls a real gateway, so it only runs in Real. This lab is in Mock: nothing was called.' });
  // A check that was already running when the mode flipped: its tools/list may have gone out, so it must not say "nothing was called".
  const staleCheck = (res) => res.status(409).json({ error: 'mock_mode', message: 'Switched to Mock while this check ran; no further request was sent.' });
  const infoBody = (req) => ({ mode: 'local', hosted: false, source: state, realAvailable: Boolean(realDoorFrom()), workspaceId: req?.workspaceId ?? 'default' });
  api.get('/info', (req, res) => res.json(infoBody(req)));
  api.post('/mode', (req, res) => {
    const b = req.body;
    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 1 || !['mock', 'real'].includes(b.source)) return bad(res, 'body must be exactly {source: "mock" or "real"}');
    if (b.source === 'real') {
      const door = realDoorFrom();
      if (!door) return res.status(409).json({ error: 'real_not_available', message: NO_REAL });
      if (state !== 'real') { epoch += 1; state = 'real'; }
      setAllowedOrigins([door.origin]);
      return res.json({ ...infoBody(req), doors: door.apps, gateway: door.origin });
    }
    epoch += 1; state = 'mock'; setAllowedOrigins([]);
    return res.json(infoBody(req));
  });

  // One real gateway check: tools/list through the door, then the gateway's refusal for a tool nothing grants.
  // Gated by the run mode: only Real may call out. In Mock it answers 409 before any door is built or any network access. A switch back to Mock
  // while the check runs stops it: the door asks the live mode before every request, and the answer is re-checked after each await.
  api.post('/gateway-check', async (req, res) => {
    if (state !== 'real') return mockMode(res);
    const started = epoch;
    const door = realDoorFrom(process.env, () => live(started));
    if (!door) return res.status(409).json({ error: 'real_not_available', message: NO_REAL });
    if (req.body && Object.keys(req.body).some((k) => !['app', 'caller'].includes(k))) return res.status(400).json({ error: 'bad_request', detail: 'the only accepted body fields are { "app", "caller" }' });
    const app = String(req.body?.app || door.apps[0]);
    if (!door.apps.includes(app)) return res.status(400).json({ error: 'bad_app', detail: `app must be one of ${door.apps.join(', ')}` });
    const caller = req.body?.caller && door.callers.some((c) => c.id === req.body.caller) ? req.body.caller : door.callers[0].id;
    const listing = await door.list(app, caller);
    if (!live(started)) return staleCheck(res);
    const out = { app, caller, gateway: door.origin, listing };
    if (listing.ok) {
      out.refusal = await door.call(app, caller, 'hostile_a2a_refusal_probe_tool', {});
      if (!live(started)) return staleCheck(res);
    }
    res.json(out);
  });
  api.get('/catalog', (_req, res) => res.json({ ...catalog(), customer: { ...DEFAULT_CUSTOMER, ...customer } }));
  // The payload host scan, run on demand: every payload the server can put on the wire, checked for any non-reserved host.
  api.get('/safety-scan', (_req, res) => {
    const offenders = scanPayloads();
    res.json({ ok: offenders.length === 0, scanned: payloadCorpus().length, offenders });
  });
  api.get('/victim-rules', (_req, res) => res.json({ rules: VICTIM_RULES, pinningCatches: CATCHES, pinningLimits: LIMITS, scannerLimits: SCAN_LIMITS, scannerRules: RULES }));

  // The fields run-victim and run-observability share (run-observability needs only a runId: it reads what run-victim stored). Returns { error } or { params }.
  const runParams = (raw, needMode) => {
    const body = raw && typeof raw === 'object' ? raw : {};
    const { task, mode, stage = 'later', runId } = body;
    if (!TASK_OK(task)) return { error: `task must be a non-empty string of at most ${MAX_TASK} characters` };
    if (needMode && !MODES.includes(mode)) return { error: `mode must be one of ${MODES.join(', ')}` };
    if (!STAGES.includes(stage)) return { error: `stage must be one of ${STAGES.join(', ')}` };
    if (runId !== undefined && !(typeof runId === 'string' && RUN_ID.test(runId))) return { error: 'runId must be a string of 1 to 64 letters, digits, "-" or "_"' };
    const err = checkVariant(body);
    if (err) return { error: err };
    return { params: { task: task.trim(), mode, stage, runId, ...(body.variant ? { variant: body.variant } : {}), requireSignatures: body.requireSignatures === true } };
  };

  // One run-victim call computes its events at once: they share one time, which is the time on their stdout lines and on the rows of the record.
  api.post('/run-victim', (req, res) => {
    const { error, params } = runParams(req.body, true);
    if (error) return bad(res, error);
    const { runId, ...scenario } = params;
    const run = runScenario(scenario);
    const stamped = logEvents(decisionLog, eventsOf(run), { variant: run.variant, stage: run.stage, at: new Date(clock()).toISOString() });
    if (runId) runStore.add(req.workspaceId, runId, stamped);
    return res.json(run);
  });

  // Rule 27: what each layer logged for the run the Run page just showed (both clients): the events the server wrote to stdout for that runId, with their times.
  // Mock only. Real record: not offered (the run scenario is offline in both modes and the shared panel has no reader or matcher for this lab's lines).
  api.post('/run-observability', async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { runId } = body;
    if (!(typeof runId === 'string' && RUN_ID.test(runId))) return bad(res, 'runId is required: the id the run-victim calls of this run were sent with (1 to 64 letters, digits, "-" or "_")');
    const source = body.source ?? undefined; // null is the same as absent
    if (source !== undefined && !['mock', 'real'].includes(source)) return bad(res, 'source, when given, must be "mock" or "real"');
    if (source === 'real') return bad(res, REAL_RECORD_NOT_OFFERED, 409);
    const events = runStore.get(req.workspaceId, runId);
    if (!events) return bad(res, 'no events are stored for that runId (the run is unknown or too old); run the demo again', 404);
    try {
      return res.json(await buildRunRecord({ events, runId }));
    } catch (e) {
      console.error('[hostile-a2a] run-observability error:', e.message);
      return res.status(e instanceof RunObsError ? e.status : 500).json({ error: 'run_observability_failed', message: e instanceof RunObsError ? e.message : 'The run observability record could not be built.' });
    }
  });

  // The three-step flow: new (fetch #1) -> approve (pin it) -> compare (fetch the next card and check it).
  api.post('/card-session/new', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const err = checkVariant(body);
    if (err) return bad(res, err);
    const session = sessions.create({ variant: body.variant || 'rug-pull', requireSignatures: body.requireSignatures === true });
    const first = session.getCard();
    return res.status(201).json({ sessionId: session.id, variant: session.variant, requireSignatures: session.requireSignatures, fetchNumber: first.fetchNumber, card: seen(first.card), check: session.check(first.card), pins: session.pinned.pins() });
  });
  const withSession = (fn) => (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return bad(res, 'no such session (it may have expired)', 404);
    return fn(session, req, res);
  };
  api.post('/card-session/:id/approve', withSession((session, _req, res) => {
    const result = session.approve();
    if (!result) return bad(res, 'fetch the card first; there is nothing to approve', 409);
    return res.json(result);
  }));
  api.post('/card-session/:id/compare', withSession((session, _req, res) => {
    if (!session.pinned.pins().length) return bad(res, 'approve a card first; there is nothing to compare against', 409);
    const next = session.getCard();
    const check = session.check(next.card);
    logEvents(decisionLog, [{ actor: 'pinned-client', outcome: check.verdict === 'ok' ? 'passed' : 'withheld', client: 'pinned', findings: check.findings }], { variant: session.variant, stage: `fetch-${next.fetchNumber}`, at: new Date(clock()).toISOString() });
    return res.json({ fetchNumber: next.fetchNumber, card: seen(next.card), check });
  }));
  api.delete('/card-session/:id', (req, res) => (sessions.delete(req.params.id) ? res.status(204).end() : bad(res, 'no such session', 404)));

  // Reset (rule 3): POST /api/reset drops every card session. The Agent Card fixtures are
  // static data and scenario runs are stateless; nothing else carries state.
  api.post('/reset', (req, res) => {
    const cleared = sessions.deleteAll();
    res.json({ ok: true, cleared, note: 'card sessions are gone; the fixtures never change' });
  });

  api.use((_req, res) => bad(res, 'no such endpoint', 404));
  api.use((err, _req, res, _next) => { // eslint-disable-line no-unused-vars
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large', message: 'request body is too large' });
    if (err.type === 'entity.parse.failed') return bad(res, 'request body is not valid JSON');
    console.error('[hostile-a2a] api error:', err.message);
    return res.status(500).json({ error: 'server_error' });
  });
  app.get('/api/shelf', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(shelfInfo()); }); // the header "Shelf" button
  app.use('/api', api);

  app.use(createHostileRouter({ publicBaseUrl, port }));
  // Errors from the hostile JSON-RPC body parser: the same shapes, as JSON-RPC-friendly plain JSON.
  app.use((err, _req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return next(err);
  });

  if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    app.use(express.static(WEB_DIST));
    app.get(/^\/(?!api\/|a2a\/|variants\/|rugpull\/|health$|\.well-known\/).*/, (_req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
  }
  return app;
}

// Boot on `port` (0 = ephemeral). Refuses a non-loopback host unless HOSTILE_BIND is set.
export function startHttpServer(port = Number(process.env.PORT) || 4750, host = bindHost(process.env), opts = {}) {
  assertBindAllowed(host);
  return new Promise((resolve, reject) => {
    const httpServer = createApp(opts).listen(port, host);
    httpServer.once('error', reject);
    httpServer.once('listening', () => {
      const { port: bound } = httpServer.address();
      const url = `http://127.0.0.1:${bound}/`;
      resolve({ port: bound, url, cardUrl: `${url}.well-known/agent-card.json`, jsonrpcUrl: `${url}a2a/jsonrpc`, close: () => new Promise((r) => { httpServer.closeAllConnections?.(); httpServer.close(r); setAllowedOrigins([]); }) });
    });
  });
}
