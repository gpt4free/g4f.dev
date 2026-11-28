// End-to-end tests for WebAuthn passkeys in the auth/members worker.
//
// Run with: node workers/auth-passkey.test.mjs

import assert from "node:assert/strict";

import authWorker, { __test } from "./auth-worker.js";

class MemoryKV {
  constructor() {
    this.values = new Map();
  }
  async get(key, options = {}) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.values.set(key, String(value));
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list() {
    return { keys: [...this.values.keys()].map((name) => ({ name })), list_complete: true };
  }
}

class MemoryBucket {
  constructor() {
    this.values = new Map();
  }
  async put(key, value) {
    this.values.set(key, typeof value === "string" ? value : String(value));
  }
  async get(key) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return { json: async () => JSON.parse(value) };
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list(options = {}) {
    const prefix = options.prefix || "";
    const limit = options.limit || 100;
    const keys = [...this.values.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = Number(options.cursor || 0);
    const end = start + limit;
    return {
      objects: keys.slice(start, end).map((key) => ({ key })),
      truncated: end < keys.length,
      cursor: end < keys.length ? String(end) : undefined
    };
  }
}

const encoder = new TextEncoder();
const RP_ID = "g4f.space";
const ORIGIN = "https://auth.g4f.space";
const ctx = { waitUntil() {} };

function makeEnv() {
  return {
    MEMBERS_KV: new MemoryKV(),
    MEMBERS_BUCKET: new MemoryBucket(),
    WEBAUTHN_RP_ID: RP_ID,
    WEBAUTHN_ORIGINS: `${ORIGIN},https://g4f.space`
  };
}

function base64urlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function concat(...arrays) {
  const result = new Uint8Array(arrays.reduce((total, array) => total + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function cborHead(major, length) {
  if (length < 24) return new Uint8Array([(major << 5) | length]);
  if (length < 256) return new Uint8Array([(major << 5) | 24, length]);
  if (length < 65536) return new Uint8Array([(major << 5) | 25, length >> 8, length & 0xff]);
  throw new Error("test encoder only supports small CBOR values");
}

function cborInt(value) {
  return cborHead(value >= 0 ? 0 : 1, value >= 0 ? value : -1 - value);
}

function cborBytes(bytes) {
  return concat(cborHead(2, bytes.length), bytes);
}

function cborText(text) {
  const bytes = encoder.encode(text);
  return concat(cborHead(3, bytes.length), bytes);
}

function cborMap(entries) {
  return concat(cborHead(5, entries.length), ...entries.flat());
}

function clientData(type, challenge, origin = ORIGIN) {
  return base64urlEncode(encoder.encode(JSON.stringify({ type, challenge, origin })));
}

function rawSignatureToDer(raw) {
  const toDerInteger = (bytes) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0) value = value.slice(1);
    if (value[0] & 0x80) value = concat(new Uint8Array([0]), value);
    return new Uint8Array([0x02, value.length, ...value]);
  };
  const body = concat(toDerInteger(raw.slice(0, 32)), toDerInteger(raw.slice(32)));
  return new Uint8Array([0x30, body.length, ...body]);
}

function writeUint32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

async function makeAttestation(rpId, credentialIdBytes, jwk, signCount) {
  const x = base64urlDecode(jwk.x);
  const y = base64urlDecode(jwk.y);
  const coseKey = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)]
  ]);
  const authData = new Uint8Array(37 + 16 + 2 + credentialIdBytes.length + coseKey.length);
  authData.set(await sha256(encoder.encode(rpId)), 0);
  authData[32] = 0x45; // UP + UV + AT
  writeUint32(authData, 33, signCount);
  authData.set(new Uint8Array(16), 53);
  authData[53] = 0;
  authData[54] = credentialIdBytes.length;
  authData.set(credentialIdBytes, 55);
  authData.set(coseKey, 55 + credentialIdBytes.length);
  const attestationObject = cborMap([
    [cborText("fmt"), cborText("none")],
    [cborText("attStmt"), cborMap([])],
    [cborText("authData"), cborBytes(authData)]
  ]);
  return base64urlEncode(attestationObject);
}

async function makeAssertion(rpId, signCount, clientDataBytes, privateKey) {
  const authData = new Uint8Array(37);
  authData.set(await sha256(encoder.encode(rpId)), 0);
  authData[32] = 0x05; // UP + UV
  writeUint32(authData, 33, signCount);
  const signedData = concat(authData, await sha256(clientDataBytes));
  const rawSignature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signedData)
  );
  return {
    authenticatorData: base64urlEncode(authData),
    signature: base64urlEncode(rawSignatureToDer(rawSignature))
  };
}

function request(url, options = {}) {
  const headers = { Origin: ORIGIN, ...(options.headers || {}) };
  return new Request(url, { ...options, headers });
}

async function jsonRequest(url, options = {}) {
  const response = await authWorker.fetch(request(url, options), options.env, ctx);
  return { response, body: await response.json() };
}

const env = makeEnv();
const user = await __test.createOrUpdateUser(env, {
  provider: "github",
  provider_id: "gh-passkey-user",
  username: "passkey-user",
  email: "passkey@example.com"
});
const sessionToken = "gfs_passkey_test_session";
await env.MEMBERS_KV.put("session:" + sessionToken, JSON.stringify({
  user_id: user.id,
  expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString()
}));
const authHeaders = { Authorization: `Bearer ${sessionToken}` };

const optionsResult = await jsonRequest("https://auth.g4f.space/members/api/user/passkeys/register/options", {
  method: "POST",
  headers: authHeaders,
  env
});
assert.equal(optionsResult.response.status, 200);
assert.equal(optionsResult.body.publicKey.rp.id, RP_ID);
assert.equal(optionsResult.body.publicKey.authenticatorSelection.userVerification, "required");
assert.ok(optionsResult.body.challengeId);
console.log("PASS: registration options use the configured relying party");

const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const jwk = await crypto.subtle.exportKey("jwk", publicKey);
const credentialIdBytes = encoder.encode("g4f-passkey-credential-one");
const credentialId = base64urlEncode(credentialIdBytes);
const registerBody = {
  challengeId: optionsResult.body.challengeId,
  name: "Laptop passkey",
  credential: {
    id: credentialId,
    rawId: credentialId,
    type: "public-key",
    response: {
      clientDataJSON: clientData("webauthn.create", optionsResult.body.publicKey.challenge),
      attestationObject: await makeAttestation(RP_ID, credentialIdBytes, jwk, 1)
    }
  }
};
const registerResult = await jsonRequest("https://auth.g4f.space/members/api/user/passkeys/register/verify", {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify(registerBody),
  env
});
assert.equal(registerResult.response.status, 200, registerResult.body.error);
assert.equal(registerResult.body.passkey.name, "Laptop passkey");
assert.equal(await env.MEMBERS_KV.get(`passkey_credential:${credentialId}`), user.id);
const storedUser = await (await env.MEMBERS_BUCKET.get(`users/${user.id}.json`)).json();
assert.equal(storedUser.passkeys.length, 1);
assert.deepEqual(Object.keys(storedUser.passkeys[0].publicKey).sort(), ["crv", "kty", "x", "y"]);
assert.equal(registerResult.body.user.passkeys[0].publicKey, undefined);
console.log("PASS: passkey registration stores a verifier and indexes the credential");

const replayRegister = await jsonRequest("https://auth.g4f.space/members/api/user/passkeys/register/verify", {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify(registerBody),
  env
});
assert.equal(replayRegister.response.status, 400);
assert.equal(await env.MEMBERS_KV.get(`passkey_challenge:${registerBody.challengeId}`), null);
console.log("PASS: registration challenges are single use");

const loginOptions = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/options", { env });
assert.equal(loginOptions.response.status, 200);
assert.deepEqual(loginOptions.body.publicKey.allowCredentials, []);
assert.equal(loginOptions.body.publicKey.rpId, RP_ID);

const loginClientDataBytes = encoder.encode(
  JSON.stringify({ type: "webauthn.get", challenge: loginOptions.body.publicKey.challenge, origin: ORIGIN })
);
const loginBody = {
  challengeId: loginOptions.body.challengeId,
  credential: {
    id: credentialId,
    rawId: credentialId,
    type: "public-key",
    response: {
      clientDataJSON: base64urlEncode(loginClientDataBytes),
      ...await makeAssertion(RP_ID, 2, loginClientDataBytes, privateKey)
    }
  }
};
const loginResult = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/verify", {
  method: "POST",
  body: JSON.stringify(loginBody),
  env
});
assert.equal(loginResult.response.status, 200, loginResult.body.error);
assert.ok(loginResult.body.session);
assert.equal(loginResult.body.user.id, user.id);
assert.match(loginResult.response.headers.get("Set-Cookie") || "", /g4f_session=/);
const loggedInUser = await (await env.MEMBERS_BUCKET.get(`users/${user.id}.json`)).json();
assert.equal(loggedInUser.passkeys[0].sign_count, 2);
assert.ok(loggedInUser.passkeys[0].last_used_at);
console.log("PASS: a valid assertion creates a session and advances the signature counter");

const replayLogin = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/verify", {
  method: "POST",
  body: JSON.stringify(loginBody),
  env
});
assert.equal(replayLogin.response.status, 400);
console.log("PASS: login challenges cannot be replayed");

const oldCounterOptions = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/options", { env });
const oldCounterData = encoder.encode(JSON.stringify({
  type: "webauthn.get",
  challenge: oldCounterOptions.body.publicKey.challenge,
  origin: ORIGIN
}));
const oldCounterResult = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/verify", {
  method: "POST",
  body: JSON.stringify({
    challengeId: oldCounterOptions.body.challengeId,
    credential: {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: base64urlEncode(oldCounterData),
        ...await makeAssertion(RP_ID, 1, oldCounterData, privateKey)
      }
    }
  }),
  env
});
assert.equal(oldCounterResult.response.status, 401);
console.log("PASS: a stale signature counter is rejected");

const wrongOriginOptions = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/options", { env });
const wrongOriginData = encoder.encode(JSON.stringify({
  type: "webauthn.get",
  challenge: wrongOriginOptions.body.publicKey.challenge,
  origin: "https://evil.example"
}));
const wrongOriginResult = await jsonRequest("https://auth.g4f.space/members/api/auth/passkey/verify", {
  method: "POST",
  body: JSON.stringify({
    challengeId: wrongOriginOptions.body.challengeId,
    credential: {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: base64urlEncode(wrongOriginData),
        ...await makeAssertion(RP_ID, 3, wrongOriginData, privateKey)
      }
    }
  }),
  env
});
assert.equal(wrongOriginResult.response.status, 400);
console.log("PASS: assertions from unexpected origins are rejected");

const removeResult = await jsonRequest("https://auth.g4f.space/members/api/user/passkeys/remove", {
  method: "POST",
  headers: { Authorization: `Bearer ${loginResult.body.session}` },
  body: JSON.stringify({ credentialId }),
  env
});
assert.equal(removeResult.response.status, 200, removeResult.body.error);
assert.deepEqual(removeResult.body.user.passkeys, []);
assert.equal(await env.MEMBERS_KV.get(`passkey_credential:${credentialId}`), null);
console.log("PASS: removing a passkey deletes its login index");
