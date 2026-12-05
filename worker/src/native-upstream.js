// Standard provider-native adapters (Anthropic Messages & Google Gemini v1beta)
// for web_chat so Claude and Gemini retain native web search, thinking streams,
// vision attachments, and exact usage billing without third-party search keys.

const DATA_IMAGE_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

function isCleanV1Base(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/$/, '');
    return url.protocol === 'https:' && (path === '/v1' || path.endsWith('/v1')) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function nativeWebProvider(candidate, route) {
  const modelId = String(candidate?.upstreamModelId || route?.upstream_id || route?.model_id || '');
  if (!isCleanV1Base(candidate?.baseUrl)) return null;
  if (/^claude-/i.test(modelId)) return 'anthropic';
  if (/^gemini-/i.test(modelId)) return 'gemini';
  return null;
}

function parseDataImage(url) {
  const match = typeof url === 'string' ? DATA_IMAGE_URL.exec(url) : null;
  return match ? { mimeType: match[1].toLowerCase(), data: match[2] } : null;
}

function cleanGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(cleanGeminiSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'additionalProperties' || key === 'strict') continue;
    out[key] = cleanGeminiSchema(value);
  }
  return out;
}

export function buildAnthropicRequest(candidate, { model, messages, maxOutput, nativeWebSearch = false, imageTool = null }) {
  const systemParts = [];
  const converted = [];
  for (const msg of messages || []) {
    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) systemParts.push(msg.content);
      continue;
    }
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = [];
    if (typeof msg.content === 'string') {
      blocks.push({ type: 'text', text: msg.content || ' ' });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text });
        } else if (part?.type === 'image_url' && part.image_url?.url) {
          const parsed = parseDataImage(part.image_url.url);
          if (parsed) blocks.push({ type: 'image', source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data } });
        }
      }
    }
    if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
    const prev = converted.at(-1);
    if (prev && prev.role === role) prev.content.push(...blocks);
    else converted.push({ role, content: blocks });
  }
  const tools = [];
  if (nativeWebSearch) tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 5 });
  if (imageTool) tools.push({ name: imageTool.name, description: imageTool.description, input_schema: imageTool.parameters });
  const body = {
    model,
    max_tokens: Math.max(1024, Math.min(maxOutput || 8192, 16384)),
    stream: true,
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
    messages: converted,
    ...(tools.length ? { tools } : {}),
  };
  return {
    url: `${candidate.baseUrl.replace(/\/$/, '')}/messages`,
    headers: {
      'x-api-key': candidate.apiKey,
      authorization: `Bearer ${candidate.apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body,
  };
}

export function buildGeminiRequest(candidate, { model, messages, maxOutput, nativeWebSearch = false, imageTool = null, includeImageTool = true, includeThinking = true }) {
  const systemParts = [];
  const contents = [];
  for (const msg of messages || []) {
    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) systemParts.push({ text: msg.content });
      continue;
    }
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    if (typeof msg.content === 'string') {
      parts.push({ text: msg.content || ' ' });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          parts.push({ text: part.text });
        } else if (part?.type === 'image_url' && part.image_url?.url) {
          const parsed = parseDataImage(part.image_url.url);
          if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
        }
      }
    }
    if (!parts.length) parts.push({ text: ' ' });
    const prev = contents.at(-1);
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  }
  const tools = [];
  if (nativeWebSearch) tools.push({ google_search: {} });
  if (imageTool && includeImageTool) {
    tools.push({
      functionDeclarations: [{
        name: imageTool.name,
        description: imageTool.description,
        parameters: cleanGeminiSchema(imageTool.parameters),
      }],
    });
  }
  const generationConfig = {
    maxOutputTokens: Math.max(1024, Math.min(maxOutput || 8192, 16384)),
    ...(includeThinking ? { thinkingConfig: { includeThoughts: true } } : {}),
  };
  const body = {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    generationConfig,
    ...(tools.length ? { tools } : {}),
  };
  const root = candidate.baseUrl.replace(/\/v1\/?$/, '');
  return {
    url: `${root}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    headers: {
      'x-goog-api-key': candidate.apiKey,
      authorization: `Bearer ${candidate.apiKey}`,
      'content-type': 'application/json',
    },
    body,
  };
}

function buildCompletedPayload({ text, citations, toolCalls, usage, searchRequests }) {
  const annotations = [...citations.values()];
  const output = [];
  if (searchRequests > 0) output.push({ type: 'web_search_call', status: 'completed' });
  for (const call of toolCalls) {
    output.push({ type: 'function_call', id: call.id, call_id: call.id, name: call.name, arguments: call.arguments });
  }
  if (text || annotations.length || !toolCalls.length) {
    output.push({ type: 'message', content: [{ type: 'output_text', text, ...(annotations.length ? { annotations } : {}) }] });
  }
  return {
    type: 'response.completed',
    response: {
      output_text: text,
      output,
      usage,
      ...(searchRequests > 0 ? { tool_usage: { web_search: { num_requests: searchRequests } } } : {}),
    },
  };
}

function addCitation(citations, url, title) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 2048 || citations.size >= 24) return;
  if (!citations.has(url)) citations.set(url, { type: 'url_citation', url, title: typeof title === 'string' ? title : '' });
}

export function translateAnthropicResponse(upstreamResponse) {
  const ct = upstreamResponse.headers.get('content-type') || '';
  const encoder = new TextEncoder();
  const sseHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' };

  if (!ct.includes('text/event-stream')) {
    const stream = new ReadableStream({
      async start(controller) {
        const emit = obj => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
        try {
          const data = await upstreamResponse.json();
          if (data.error || data.type === 'error') {
            emit({ type: 'response.failed', error: data.error || data });
            controller.close();
            return;
          }
          let text = '';
          const citations = new Map();
          const toolCalls = [];
          for (const block of data.content || []) {
            if (block.type === 'thinking' && block.thinking) emit({ type: 'response.reasoning_summary_text.delta', delta: block.thinking });
            if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
              for (const entry of block.content) if (entry?.type === 'web_search_result') addCitation(citations, entry.url, entry.title);
            }
            if (block.type === 'text' && typeof block.text === 'string') {
              text += block.text;
              for (const c of block.citations || []) addCitation(citations, c.url, c.title);
              emit({ type: 'response.output_text.delta', delta: block.text });
            }
            if (block.type === 'tool_use') {
              const call = { id: block.id || 'call_1', name: block.name || '', arguments: JSON.stringify(block.input || {}) };
              toolCalls.push(call);
              emit({ type: 'response.output_item.done', output_index: toolCalls.length - 1, item: { type: 'function_call', id: call.id, call_id: call.id, name: call.name, arguments: call.arguments } });
            }
          }
          const u = data.usage || {};
          const cacheRead = Number.isSafeInteger(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0;
          const cacheWrite = Number.isSafeInteger(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0;
          const baseIn = Number.isSafeInteger(u.input_tokens) ? u.input_tokens : 0;
          const outTokens = Number.isSafeInteger(u.output_tokens) ? u.output_tokens : 0;
          const searchRequests = Number.isSafeInteger(u.server_tool_use?.web_search_requests) ? u.server_tool_use.web_search_requests : 0;
          emit(buildCompletedPayload({
            text, citations, toolCalls, searchRequests,
            usage: { input_tokens: baseIn + cacheRead + cacheWrite, output_tokens: outTokens, input_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite } },
          }));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) { return upstreamResponse.body?.cancel(reason); },
    });
    return new Response(stream, { status: 200, headers: sseHeaders });
  }

  const reader = upstreamResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', text = '', baseIn = 0, cacheRead = 0, cacheWrite = 0, outTokens = 0, searchRequests = 0, usageSeen = false, failed = false;
  const blocks = new Map(), citations = new Map(), toolCalls = [];

  const stream = new ReadableStream({
    async pull(controller) {
      const emit = obj => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
      const handleLine = line => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        let payload;
        try { payload = JSON.parse(raw); } catch { return; }
        if (payload.type === 'error' || payload.error) {
          failed = true;
          emit({ type: 'response.failed', error: payload.error || payload });
          return;
        }
        if (payload.type === 'message_start') {
          const u = payload.message?.usage;
          if (u && Number.isSafeInteger(u.input_tokens)) {
            usageSeen = true;
            baseIn = u.input_tokens;
            if (Number.isSafeInteger(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens;
            if (Number.isSafeInteger(u.cache_creation_input_tokens)) cacheWrite = u.cache_creation_input_tokens;
            if (Number.isSafeInteger(u.output_tokens)) outTokens = u.output_tokens;
          }
          return;
        }
        if (payload.type === 'content_block_start') {
          const idx = payload.index ?? blocks.size;
          const b = payload.content_block || {};
          blocks.set(idx, { index: idx, type: b.type, id: b.id, name: b.name, args: '' });
          if (b.type === 'thinking') emit({ type: 'response.reasoning_summary_text.delta', delta: '' });
          if (b.type === 'server_tool_use' && b.name === 'web_search') {
            searchRequests = Math.max(searchRequests, 1);
            emit({ type: 'response.web_search_call.searching' });
          }
          if (b.type === 'web_search_tool_result') {
            if (Array.isArray(b.content)) {
              for (const entry of b.content) if (entry?.type === 'web_search_result') addCitation(citations, entry.url, entry.title);
            }
            emit({ type: 'response.web_search_call.completed' });
          }
          return;
        }
        if (payload.type === 'content_block_delta') {
          const idx = payload.index ?? 0;
          const d = payload.delta || {};
          if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
            emit({ type: 'response.reasoning_summary_text.delta', delta: d.thinking });
          } else if (d.type === 'text_delta' && typeof d.text === 'string') {
            text += d.text;
            emit({ type: 'response.output_text.delta', delta: d.text });
          } else if (d.type === 'citations_delta' && d.citation?.url) {
            addCitation(citations, d.citation.url, d.citation.title);
          } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
            const active = blocks.get(idx);
            if (active) active.args += d.partial_json;
          }
          return;
        }
        if (payload.type === 'content_block_stop') {
          const active = blocks.get(payload.index);
          if (active?.type === 'tool_use') {
            const call = { id: active.id || `call_${toolCalls.length + 1}`, name: active.name || '', arguments: active.args || '{}' };
            toolCalls.push(call);
            emit({ type: 'response.output_item.done', output_index: toolCalls.length - 1, item: { type: 'function_call', id: call.id, call_id: call.id, name: call.name, arguments: call.arguments } });
          }
          return;
        }
        if (payload.type === 'message_delta') {
          const u = payload.usage;
          if (u) {
            if (Number.isSafeInteger(u.output_tokens)) outTokens = u.output_tokens;
            if (Number.isSafeInteger(u.input_tokens)) { usageSeen = true; baseIn = u.input_tokens; }
            if (Number.isSafeInteger(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens;
            if (Number.isSafeInteger(u.cache_creation_input_tokens)) cacheWrite = u.cache_creation_input_tokens;
            if (Number.isSafeInteger(u.server_tool_use?.web_search_requests)) searchRequests = u.server_tool_use.web_search_requests;
          }
          return;
        }
        if (payload.type === 'message_stop' && !failed && usageSeen) {
          emit(buildCompletedPayload({
            text, citations, toolCalls, searchRequests,
            usage: { input_tokens: baseIn + cacheRead + cacheWrite, output_tokens: outTokens, input_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite } },
          }));
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer) handleLine(buffer.replace(/\r$/, ''));
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            handleLine(buffer.slice(0, nl).replace(/\r$/, ''));
            buffer = buffer.slice(nl + 1);
          }
          if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(stream, { status: 200, headers: sseHeaders });
}

export function translateGeminiResponse(upstreamResponse) {
  const ct = upstreamResponse.headers.get('content-type') || '';
  const encoder = new TextEncoder();
  const sseHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' };

  const createProcessor = emit => {
    let text = '', promptTokens = 0, candidateTokens = 0, thoughtTokens = 0, cachedTokens = 0;
    let usageSeen = false, finishSeen = false, failed = false, searchCount = 0, searchStarted = false, searchDone = false;
    const citations = new Map(), toolCalls = [];

    const processChunk = payload => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.error) {
        failed = true;
        emit({ type: 'response.failed', error: payload.error });
        return;
      }
      const um = payload.usageMetadata;
      if (um && Number.isSafeInteger(um.promptTokenCount)) {
        usageSeen = true;
        promptTokens = um.promptTokenCount;
        if (Number.isSafeInteger(um.candidatesTokenCount)) candidateTokens = um.candidatesTokenCount;
        if (Number.isSafeInteger(um.thoughtsTokenCount)) thoughtTokens = um.thoughtsTokenCount;
        if (Number.isSafeInteger(um.cachedContentTokenCount)) cachedTokens = um.cachedContentTokenCount;
      }
      const cand = payload.candidates?.[0];
      if (!cand) return;
      if (cand.finishReason) finishSeen = true;
      const gm = cand.groundingMetadata;
      if (gm) {
        if (Array.isArray(gm.webSearchQueries) && gm.webSearchQueries.length) {
          searchCount = Math.max(searchCount, gm.webSearchQueries.length);
          if (!searchStarted) { searchStarted = true; emit({ type: 'response.web_search_call.searching' }); }
        }
        for (const chunk of gm.groundingChunks || []) {
          if (chunk?.web?.uri) addCitation(citations, chunk.web.uri, chunk.web.title);
        }
      }
      for (const part of cand.content?.parts || []) {
        if (part.thought === true && typeof part.text === 'string') {
          emit({ type: 'response.reasoning_summary_text.delta', delta: part.text });
        } else if (typeof part.text === 'string' && part.text) {
          if (searchStarted && !searchDone) { searchDone = true; emit({ type: 'response.web_search_call.completed' }); }
          text += part.text;
          emit({ type: 'response.output_text.delta', delta: part.text });
        } else if (part.functionCall && typeof part.functionCall.name === 'string') {
          const call = { id: `call_${toolCalls.length + 1}`, name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) };
          toolCalls.push(call);
          emit({ type: 'response.output_item.done', output_index: toolCalls.length - 1, item: { type: 'function_call', id: call.id, call_id: call.id, name: call.name, arguments: call.arguments } });
        }
      }
    };

    const finalize = () => {
      if (failed || !usageSeen || (!finishSeen && !text && !toolCalls.length)) return;
      if (searchStarted && !searchDone) { searchDone = true; emit({ type: 'response.web_search_call.completed' }); }
      const safeCached = Math.min(Math.max(0, cachedTokens), promptTokens);
      const outputTokens = Math.max(0, candidateTokens) + Math.max(0, thoughtTokens);
      emit(buildCompletedPayload({
        text, citations, toolCalls, searchRequests: searchCount,
        usage: { input_tokens: promptTokens, output_tokens: outputTokens, input_tokens_details: { cached_tokens: safeCached } },
      }));
    };
    return { processChunk, finalize };
  };

  if (!ct.includes('text/event-stream')) {
    const stream = new ReadableStream({
      async start(controller) {
        const emit = obj => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
        const { processChunk, finalize } = createProcessor(emit);
        try {
          const data = await upstreamResponse.json();
          for (const chunk of Array.isArray(data) ? data : [data]) processChunk(chunk);
          finalize();
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) { return upstreamResponse.body?.cancel(reason); },
    });
    return new Response(stream, { status: 200, headers: sseHeaders });
  }

  const reader = upstreamResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const stream = new ReadableStream({
    async start(controller) {
      const emit = obj => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
      const { processChunk, finalize } = createProcessor(emit);
      const handleLine = line => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        try { processChunk(JSON.parse(raw)); } catch {}
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer) handleLine(buffer.replace(/\r$/, ''));
            finalize();
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            handleLine(buffer.slice(0, nl).replace(/\r$/, ''));
            buffer = buffer.slice(nl + 1);
          }
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(stream, { status: 200, headers: sseHeaders });
}

export async function fetchNativeWebUpstream(candidate, opts, signal) {
  const { provider } = opts;
  const run = async req => fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal, redirect: 'manual' });
  const unsupportedRoute = status => status === 404 || status === 405 || status === 501;

  if (provider === 'anthropic') {
    let res = await run(buildAnthropicRequest(candidate, opts));
    if (res.status === 400 && opts.nativeWebSearch) {
      await res.body?.cancel();
      res = await run(buildAnthropicRequest(candidate, { ...opts, nativeWebSearch: false }));
    }
    if (unsupportedRoute(res.status) || res.status === 400) { await res.body?.cancel(); return null; }
    if (!res.ok) return { response: res, translated: false };
    return { response: translateAnthropicResponse(res), translated: true };
  }

  if (provider === 'gemini') {
    let res = await run(buildGeminiRequest(candidate, opts));
    if (res.status === 400 && opts.imageTool) {
      await res.body?.cancel();
      res = await run(buildGeminiRequest(candidate, { ...opts, includeImageTool: false }));
    }
    if (res.status === 400) {
      await res.body?.cancel();
      res = await run(buildGeminiRequest(candidate, { ...opts, includeImageTool: false, includeThinking: false }));
    }
    if (unsupportedRoute(res.status) || res.status === 400) { await res.body?.cancel(); return null; }
    if (!res.ok) return { response: res, translated: false };
    return { response: translateGeminiResponse(res), translated: true };
  }

  return null;
}
