// Test helper: run a function with HAA_* settings in the environment (or none at all), the settings file pointed at nothing, and restore afterwards.
// realDoorFrom reads both the environment and the file, so a test that does not pin them would depend on the machine it runs on.
export const KEY = 'test-agent-key-not-a-secret';

export async function withSettings(url, fn) {
  const saved = {};
  for (const k of Object.keys(process.env)) if (k.startsWith('HAA_') || k === 'STANDALONE_ENV') { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.STANDALONE_ENV = '/nonexistent/hostile-a2a-test.env';
  if (url) Object.assign(process.env, { HAA_GW_URL: url, HAA_GW_APPS: 'hostile-a2a', HAA_GW_KEY_LAB_AGENT: KEY });
  try { return await fn(); } finally {
    for (const k of Object.keys(process.env)) if (k.startsWith('HAA_') || k === 'STANDALONE_ENV') delete process.env[k];
    Object.assign(process.env, saved);
  }
}
export const withNoSettings = (fn) => withSettings(null, fn);
