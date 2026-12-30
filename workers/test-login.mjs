// Test helper: the API answers 401 without an account, so tests about what
// happens after that send LOGIN and run with an env from signedIn().
const SESSION = "gfs_test-login-session";
const USER = { id: "user_test_login", username: "tester", tier: "pro", custom_servers: [] };

export const LOGIN = { Cookie: `g4f_session=${SESSION}` };

export function signedIn(env = {}) {
  const kv = env.MEMBERS_KV;
  const own = {
    [`session:${SESSION}`]: () => ({ user_id: USER.id, expires_at: new Date(Date.now() + 3600e3).toISOString() }),
    [`user:${USER.id}`]: () => USER
  };
  return {
    ...env,
    MEMBERS_KV: {
      async get(key, ...rest) { return own[key] ? JSON.stringify(own[key]()) : (await kv?.get(key, ...rest)) ?? null; },
      async put(...args) { return kv?.put(...args); },
      async delete(...args) { return kv?.delete(...args); }
    }
  };
}

// The API worker batches rate-limit counters of signed-in users for 5 seconds,
// and tests that await waitUntil() work would sit through that every time.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 1 : ms, ...args);
