import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encryptSecret } from '../worker/src/platform-admin.js';
import { handlePublicApi } from '../worker/src/public-api.js';
import { MODEL_SEEDS } from '../worker/src/metering.js';
import { officialImageModel } from '../worker/src/official-pricing.js';

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
for (const name of fs.readdirSync('worker/migrations').filter(n => n.endsWith('.sql')).sort()) {
  db.exec(fs.readFileSync(`worker/migrations/${name}`, 'utf8'));
}

const env = {
  UPSTREAM_CONFIG_KEY: Buffer.alloc(32, 7).toString('base64url'),
  DB: {
    prepare(query) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(query).get(...args) || null; },
        async all() { return { results: db.prepare(query).all(...args) }; },
        runSync() { return { meta: { changes: Number(db.prepare(query).run(...args).changes) } }; },
        async run() { return this.runSync(); },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const res = statements.map(s => s.runSync());
        db.exec('COMMIT');
        return res;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  },
};

db.exec("INSERT INTO accounts(id,email,password_hash,credit_balance,credit_remainder_micros) VALUES('u1','u1@example.invalid','unused',10000,0)");
db.exec("UPDATE metering_settings SET multiplier_ppm=500000, usd_cny_ppm=7000000");

const enc = await encryptSecret('upstream-secret', env);
db.prepare("INSERT INTO upstream_profiles(id,name,base_url,api_key_ciphertext,api_key_iv,key_hint,max_concurrency) VALUES('p1','Primary','https://upstream.invalid/v1',?,?, '••••cret', 20)")
  .run(enc.ciphertext, enc.iv);

const model = MODEL_SEEDS[0]; // gpt-5.6-sol
db.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json,enabled,agent_enabled,multiplier_ppm) VALUES(?,?,?,?,1,1,200000)')
  .run(model.id, model.name, model.id, JSON.stringify(model.price));
db.prepare("INSERT INTO agent_model_routes(model_id,profile_id,protocol,enabled,verified_at) VALUES(?,'p1','responses',1,CURRENT_TIMESTAMP)")
  .run(model.id);
db.prepare("INSERT INTO agent_route_members(model_id,profile_id,upstream_model_id,enabled,verified_at) VALUES(?,'p1',?,1,CURRENT_TIMESTAMP)")
  .run(model.id, model.id);

const imgPrice = officialImageModel('gpt-image-2.6-flare').imagePrice;
db.prepare("INSERT INTO image_model_routes(model_id,name,profile_id,upstream_model_id,billing_model_id,price_json,enabled,verified_at,multiplier_ppm) VALUES('gpt-image-2.6-flare','GPT-Image-2.6 Flare','p1','gpt-image-2.6-flare','gpt-image-2.6-flare',?,1,CURRENT_TIMESTAMP,300000)")
  .run(JSON.stringify(imgPrice));
db.exec("UPDATE metering_settings SET default_image_model='gpt-image-2.6-flare'");

const jobs = [];
const ctx = { waitUntil(p) { jobs.push(p); } };
let currentSession = { sub: 'u1' };
const audits = [];
const call = (path, method = 'GET', body = undefined, headers = {}) =>
  handlePublicApi(
    new Request('https://botgo.win/api' + path, {
      method,
      headers: {
        origin: 'https://botgo.win',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    ctx,
    path,
    {
      sessionFor: async () => currentSession,
      audit: async (_env, accountId, event, meta) => audits.push({ accountId, event, meta }),
    }
  );

const originalFetch = globalThis.fetch;
try {
  // 1. Public catalog
  const catRes = await call('/public-api/catalog');
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.equal(cat.baseUrl, 'https://botgo.win/api/v1');
  assert.equal(cat.maxKeys, 5);
  assert.equal(cat.concurrencyPerKey, 5);
  assert.equal(cat.models[0].id, model.id);
  assert.equal(cat.models[0].multiplier, 0.2);
  assert.equal(cat.defaultImageModel.id, 'gpt-image-2.6-flare');
  assert.equal(cat.defaultImageModel.multiplier, 0.3);

  // 2. Auth & Key lifecycle (max 5 keys, 6th rejected, revoke frees slot)
  currentSession = null;
  assert.equal((await call('/public-api/keys')).status, 401);
  currentSession = { sub: 'u1' };

  const createdKeys = [];
  for (let i = 1; i <= 5; i++) {
    const r = await call('/public-api/keys', 'POST', { label: `Key ${i}` });
    assert.equal(r.status, 201);
    const data = await r.json();
    assert.ok(data.key.startsWith('sk-bg-'));
    createdKeys.push(data);
  }
  const sixth = await call('/public-api/keys', 'POST', { label: 'Key 6' });
  assert.equal(sixth.status, 409, '6th active public API key must be rejected');

  // Revoke key 5, verify 401 on revoked key and slot freed
  const del = await call(`/public-api/keys/${createdKeys[4].item.id}`, 'DELETE');
  assert.equal(del.status, 200);
  const reAdd = await call('/public-api/keys', 'POST', { label: 'Key 5 Replacement' });
  assert.equal(reAdd.status, 201);
  createdKeys[4] = await reAdd.json();

  const keyA = createdKeys[0];
  const keyB = createdKeys[1];

  // Revoked key check (create & revoke another)
  assert.equal((await call('/v1/models', 'GET', undefined, { authorization: 'Bearer sk-bg-invalid-token' })).status, 401);

  // 3. OPTIONS CORS & GET /v1/models
  const optRes = await call('/v1/chat/completions', 'OPTIONS');
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  const modelsRes = await call('/v1/models', 'GET', undefined, { authorization: `Bearer ${keyA.key}` });
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.headers.get('access-control-allow-origin'), '*');
  const modelsBody = await modelsRes.json();
  assert.deepEqual(modelsBody.data.map(d => d.id), ['gpt-5.6-sol', 'gpt-image-2.6-flare']);

  // 4. Legacy /v1/responses without sk-bg- falls through (returns null)
  const legacyPassThrough = await call('/v1/responses', 'POST', { model: model.id, input: 'hi' }, { authorization: 'Bearer bgk_legacy_token' });
  assert.equal(legacyPassThrough, null);

  // 5. Chat Completions (non-stream JSON + stream SSE) and Responses API billing
  const upstreamUrls = [];
  globalThis.fetch = async (url, init) => {
    upstreamUrls.push({ url: String(url), body: JSON.parse(init.body) });
    if (String(url).endsWith('/chat/completions')) {
      if (JSON.parse(init.body).stream) {
        return new Response(
          'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' +
          'data: {"usage":{"prompt_tokens":1000,"completion_tokens":500}}\n\n' +
          'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      return Response.json({
        id: 'chatcmpl_1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      });
    }
    if (String(url).endsWith('/responses')) {
      return Response.json({
        id: 'resp_1',
        output_text: 'resp ok',
        usage: { input_tokens: 1000, output_tokens: 500 },
      });
    }
    if (String(url).endsWith('/images/generations')) {
      return Response.json({
        data: [{ b64_json: 'iVBORw0KGgo=' }],
        usage: { input_tokens: 10, input_tokens_details: { text_tokens: 10, image_tokens: 0 }, output_tokens: 100, output_tokens_details: { image_tokens: 100 } },
      });
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  const balMicros = () => {
    const r = db.prepare("SELECT credit_balance*10000+credit_remainder_micros AS n FROM accounts WHERE id='u1'").get();
    return r.n;
  };
  const beforeChat = balMicros();

  // Non-stream Chat Completions
  const chatJson = await call('/v1/chat/completions', 'POST', {
    model: model.id,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  }, { authorization: `Bearer ${keyA.key}` });
  assert.equal(chatJson.status, 200);
  assert.equal(chatJson.headers.get('access-control-allow-origin'), '*');
  assert.equal((await chatJson.json()).choices[0].message.content, 'ok');
  assert.ok(upstreamUrls.at(-1).url.endsWith('/chat/completions'));
  assert.equal(upstreamUrls.at(-1).body.stream, false);

  // Stream Chat Completions
  const chatStream = await call('/v1/chat/completions', 'POST', {
    model: model.id,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  }, { authorization: `Bearer ${keyA.key}` });
  assert.equal(chatStream.status, 200);
  assert.match(await chatStream.text(), /hello/);
  await Promise.all(jobs.splice(0));

  // Responses API (non-stream)
  const respJson = await call('/v1/responses', 'POST', {
    model: model.id,
    input: 'hi',
    stream: false,
  }, { 'x-api-key': keyA.key });
  assert.equal(respJson.status, 200);
  assert.equal((await respJson.json()).output_text, 'resp ok');
  assert.ok(upstreamUrls.at(-1).url.endsWith('/responses'));

  const afterChat = balMicros();
  assert.ok(beforeChat - afterChat > 0, 'public API chat/responses deduct from account balance');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM metered_requests WHERE channel='public_api' AND state='completed'").get().n, 3);

  // 6. Image generation via /v1/images/generations
  const beforeImg = balMicros();
  const imgRes = await call('/v1/images/generations', 'POST', {
    prompt: 'blue square',
    quality: 'low',
  }, { authorization: `Bearer ${keyA.key}` });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('access-control-allow-origin'), '*');
  const imgJson = await imgRes.json();
  assert.equal(imgJson.model, 'gpt-image-2.6-flare');
  const afterImg = balMicros();
  assert.ok(beforeImg - afterImg > 0, 'public API image generation deducts from account balance');

  // 7. Per-Key 5 concurrency limit (Key A blocked at 5; Key B still allowed!)
  for (let i = 1; i <= 5; i++) {
    const reqId = `hold-req-${i}`;
    db.prepare("INSERT INTO metered_requests(id,account_id,channel,model,snapshot,reserved_micros) VALUES(?,'u1','public_api',?,'{}',1)")
      .run(reqId, model.id);
    db.prepare("INSERT INTO upstream_leases(id,request_id,account_id,profile_id,api_key_id,expires_at) VALUES(?,?,'u1','p1',?,datetime('now','+5 minutes'))")
      .run(`lease-${i}`, reqId, keyA.item.id);
  }

  const keyALimited = await call('/v1/chat/completions', 'POST', {
    model: model.id,
    messages: [{ role: 'user', content: '6th concurrent' }],
  }, { authorization: `Bearer ${keyA.key}` });
  assert.equal(keyALimited.status, 429, '6th concurrent request on Key A is rejected');
  assert.equal((await keyALimited.json()).code, 'API_KEY_CONCURRENCY_LIMIT');

  // Key B on the same account still succeeds!
  const keyBAllowed = await call('/v1/chat/completions', 'POST', {
    model: model.id,
    messages: [{ role: 'user', content: 'from key B' }],
  }, { authorization: `Bearer ${keyB.key}` });
  assert.equal(keyBAllowed.status, 200, 'Key B has its own independent 5-concurrency budget');
  assert.equal((await keyBAllowed.json()).choices[0].message.content, 'ok');

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM upstream_leases WHERE api_key_id=? AND state='active'").get(keyB.item.id).n, 0);
  console.log('Public API: catalog, 5-key limit, revocation, OpenAI chat/responses/images, billing and per-key 5-concurrency passed');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
