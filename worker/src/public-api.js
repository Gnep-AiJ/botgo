import { agentRoutes, availableAgentRoutes, resolveAgentCandidates, imageModelRoutes, handleImageGeneration } from './opencode-gateway.js';
import { catalog, meteredProxy } from './metering.js';
import { NATIVE_REQUEST_MAX_BYTES } from './native-capabilities.js';

const MAX_PUBLIC_API_KEYS = 5;
const CONCURRENCY_PER_KEY = 5;
const PUBLIC_API_PREFIX = 'sk-bg-';
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, x-api-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

const json = (body, status = 200, extra = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...extra } });

function openaiError(message, status = 400, type = 'invalid_request_error', code = null) {
  return Response.json(
    { error: { message, type, ...(code ? { code } : {}) } },
    { status, headers: { 'cache-control': 'no-store', ...CORS_HEADERS } }
  );
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return base64url(new Uint8Array(digest));
}

function extractApiToken(request) {
  const auth = request.headers.get('authorization');
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const xKey = request.headers.get('x-api-key');
  return xKey ? xKey.trim() : '';
}

function sameOriginWrite(request) {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return false;
  return request.headers.get('sec-fetch-site') !== 'cross-site';
}

async function boundedJson(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error('BODY_TOO_LARGE');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function verifyPublicApiKey(request, env, ctx) {
  const raw = extractApiToken(request);
  if (!raw || !raw.startsWith(PUBLIC_API_PREFIX)) return null;
  const keyHash = await sha256(raw);
  const row = await env.DB.prepare(
    `SELECT k.id, k.account_id, a.status, a.billing_blocked
     FROM api_keys k JOIN accounts a ON a.id = k.account_id
     WHERE k.key_hash = ? AND k.scope = 'public_api' AND k.revoked_at IS NULL
       AND (k.expires_at IS NULL OR k.expires_at > CURRENT_TIMESTAMP)`
  ).bind(keyHash).first();
  if (!row || row.status !== 'active' || row.billing_blocked) return null;
  const touch = env.DB.prepare('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').bind(row.id).run().catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(touch);
  return row;
}

async function publicCatalogData(env, requestUrl) {
  const [routes, data, images] = await Promise.all([
    agentRoutes(env),
    catalog(env),
    imageModelRoutes(env),
  ]);
  const settings = data.settings;
  const models = availableAgentRoutes(routes).map((r) => {
    let p = {};
    try { p = JSON.parse(r.price_json || '{}'); } catch {}
    return {
      id: r.model_id,
      name: r.name,
      price: {
        input: Number(p.input) || 0,
        output: Number(p.output) || 0,
        date: p.date || null,
      },
      multiplier: Number(((r.multiplier_ppm ?? settings.multiplier_ppm) / 1e6).toFixed(6)),
    };
  });
  const defaultImgRow = settings.default_image_model
    ? images.find((img) => img.model_id === settings.default_image_model) || null
    : null;
  let defaultImageModel = null;
  if (defaultImgRow) {
    let p = {};
    try { p = JSON.parse(defaultImgRow.price_json || '{}'); } catch {}
    defaultImageModel = {
      id: defaultImgRow.model_id,
      name: defaultImgRow.name,
      price: {
        textInput: Number(p.textInput) || 0,
        imageInput: Number(p.imageInput) || 0,
        imageOutput: Number(p.imageOutput) || 0,
        date: p.date || null,
      },
      multiplier: Number(((defaultImgRow.multiplier_ppm ?? settings.multiplier_ppm) / 1e6).toFixed(6)),
    };
  }
  return {
    baseUrl: `${new URL(requestUrl).origin}/api/v1`,
    maxKeys: MAX_PUBLIC_API_KEYS,
    concurrencyPerKey: CONCURRENCY_PER_KEY,
    models,
    defaultImageModel,
  };
}

export async function handlePublicApi(request, env, ctx, path, { sessionFor, audit }) {
  if (path === '/public-api/catalog' && request.method === 'GET') {
    return json(await publicCatalogData(env, request.url));
  }

  if (path === '/public-api/keys' || /^\/public-api\/keys\/[A-Za-z0-9-]{1,128}$/.test(path)) {
    const session = await sessionFor(request, env);
    if (!session?.sub) return json({ error: '请先登录 BotGo。' }, 401);
    const account = await env.DB.prepare('SELECT id, status FROM accounts WHERE id = ?').bind(session.sub).first();
    if (!account || account.status !== 'active') return json({ error: '账户不可用。' }, 403);

    if (path === '/public-api/keys' && request.method === 'GET') {
      const rows = (await env.DB.prepare(
        `SELECT id, key_prefix, label, last_used_at, created_at
         FROM api_keys
         WHERE account_id = ? AND scope = 'public_api' AND revoked_at IS NULL
         ORDER BY created_at DESC`
      ).bind(account.id).all()).results || [];
      return json({ maxKeys: MAX_PUBLIC_API_KEYS, concurrencyPerKey: CONCURRENCY_PER_KEY, keys: rows });
    }

    if (!sameOriginWrite(request)) return json({ error: '请求来源无效。' }, 403);

    if (path === '/public-api/keys' && request.method === 'POST') {
      let body = {};
      try { body = (await boundedJson(request, 4096)) || {}; } catch { return json({ error: '请求格式无效。' }, 400); }
      const rawLabel = typeof body.label === 'string' ? body.label.trim().replace(/[\r\n\t]+/g, ' ') : '';
      const label = (rawLabel || 'API Key').slice(0, 40);
      const id = crypto.randomUUID();
      const rawKey = `${PUBLIC_API_PREFIX}${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
      const keyHash = await sha256(rawKey);
      const keyPrefix = `${rawKey.slice(0, 10)}…${rawKey.slice(-4)}`;
      try {
        await env.DB.prepare(
          `INSERT INTO api_keys(id, account_id, key_hash, key_prefix, label, scope)
           VALUES(?, ?, ?, ?, ?, 'public_api')`
        ).bind(id, account.id, keyHash, keyPrefix, label).run();
      } catch (error) {
        if (String(error).includes('API_KEY_LIMIT_REACHED')) {
          return json({ error: `每账号最多创建 ${MAX_PUBLIC_API_KEYS} 个有效 API Key，请先撤销不用的 Key。` }, 409);
        }
        throw error;
      }
      await audit(env, account.id, 'public_api_key_created', { keyId: id, keyPrefix });
      const item = await env.DB.prepare(
        'SELECT id, key_prefix, label, last_used_at, created_at FROM api_keys WHERE id = ?'
      ).bind(id).first();
      return json({ key: rawKey, item }, 201);
    }

    const deleteMatch = path.match(/^\/public-api\/keys\/([A-Za-z0-9-]{1,128})$/);
    if (deleteMatch && request.method === 'DELETE') {
      const result = await env.DB.prepare(
        `UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP
         WHERE id = ? AND account_id = ? AND scope = 'public_api' AND revoked_at IS NULL`
      ).bind(deleteMatch[1], account.id).run();
      if (!result.meta?.changes) return json({ error: 'API Key 不存在或已撤销。' }, 404);
      await audit(env, account.id, 'public_api_key_revoked', { keyId: deleteMatch[1] });
      return json({ ok: true });
    }

    return json({ error: '方法不支持。' }, 405);
  }

  const isV1 = path === '/v1/models' || path === '/v1/chat/completions' || path === '/v1/responses' || path === '/v1/images/generations';
  if (!isV1) return null;

  const token = extractApiToken(request);
  // Preserve legacy /v1/models and /v1/responses behavior when not using a Public API key (`sk-bg-`).
  if ((path === '/v1/models' || path === '/v1/responses') && request.method !== 'OPTIONS' && !token.startsWith(PUBLIC_API_PREFIX)) {
    return null;
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'access-control-max-age': '86400' } });
  }

  const apiKey = await verifyPublicApiKey(request, env, ctx);
  if (!apiKey) {
    return openaiError('API Key 无效、已撤销或账户受限。', 401, 'authentication_error', 'invalid_api_key');
  }

  if (path === '/v1/models') {
    if (request.method !== 'GET') return openaiError('Method not allowed.', 405, 'invalid_request_error', 'method_not_allowed');
    const data = await publicCatalogData(env, request.url);
    const list = [
      ...data.models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'botgo' })),
      ...(data.defaultImageModel ? [{ id: data.defaultImageModel.id, object: 'model', created: 0, owned_by: 'botgo' }] : []),
    ];
    return json({ object: 'list', data: list }, 200, CORS_HEADERS);
  }

  if (request.method !== 'POST') {
    return openaiError('Method not allowed.', 405, 'invalid_request_error', 'method_not_allowed');
  }

  if (path === '/v1/images/generations') {
    const response = await handleImageGeneration(request, env, { account_id: apiKey.account_id }, {
      channel: 'public_api',
      apiKeyId: apiKey.id,
    });
    return withCors(response);
  }

  const protocol = path === '/v1/chat/completions' ? 'chat' : 'responses';
  let body;
  try {
    body = await boundedJson(request, NATIVE_REQUEST_MAX_BYTES);
  } catch (error) {
    if (error?.message === 'BODY_TOO_LARGE') {
      return openaiError('请求体超过 16 MiB 上限。', 413, 'invalid_request_error', 'request_too_large');
    }
    return openaiError('请求体必须为有效的 JSON。', 400, 'invalid_request_error', 'invalid_json');
  }

  if (!body || typeof body.model !== 'string' || !body.model.trim()) {
    return openaiError('缺少有效的 model 字段。', 400, 'invalid_request_error', 'missing_model');
  }
  if (protocol === 'chat' && (!Array.isArray(body.messages) || !body.messages.length)) {
    return openaiError('messages 必须为非空数组。', 400, 'invalid_request_error', 'invalid_messages');
  }
  if (protocol === 'responses' && body.input === undefined) {
    return openaiError('缺少 input 字段。', 400, 'invalid_request_error', 'missing_input');
  }

  const route = availableAgentRoutes(await agentRoutes(env)).find((r) => r.model_id === body.model);
  if (!route) {
    return openaiError(`模型 ${body.model} 不存在或未启用。`, 404, 'invalid_request_error', 'model_not_found');
  }
  const candidates = await resolveAgentCandidates(env, route);
  if (!candidates.length) {
    return openaiError('当前模型没有可用的上游配置。', 503, 'server_error', 'upstream_unavailable');
  }

  const response = await meteredProxy(request, env, ctx, {
    accountId: apiKey.account_id,
    channel: 'public_api',
    body,
    candidates,
    agentRoute: route,
    apiKeyId: apiKey.id,
    forceProtocol: protocol,
    allowNonStream: true,
  });
  return withCors(response);
}
