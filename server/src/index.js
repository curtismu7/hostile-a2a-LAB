import { fileURLToPath } from 'node:url';
import { startHttpServer } from './app.js';
import { allPassed, runChecks } from './doctor.js';
import { installNetguard } from './netguard.js';

// Local runs read the repo-root .env (real env vars win).
try { process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url))); } catch { /* no .env */ }

const checks = runChecks();
if (!allPassed(checks)) {
  for (const c of checks.filter((x) => x.level === 'fail')) console.error(`[hostile-a2a] refusing to start: ${c.id}: ${c.detail}`);
  process.exit(1);
}
// Zero outbound until the visitor switches to Real: the guard refuses every non-loopback fetch, TCP/TLS socket and dns.lookup (not dns.resolve*, dns.promises or dgram); app.js permits the one
// gateway host name only while Real and releases it on the switch back to Mock.
installNetguard();
const { url, cardUrl } = await startHttpServer();
console.log(`[hostile-a2a] poisoned A2A v0.3.0 Agent Card at ${cardUrl} (loopback unless HOSTILE_BIND is set)`);
console.log(`[hostile-a2a] JSON-RPC: POST ${url}a2a/jsonrpc | API: ${url}api/health`);
