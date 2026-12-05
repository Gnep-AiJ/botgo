import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nativeWebProvider, buildAnthropicRequest, buildGeminiRequest, translateAnthropicResponse, translateGeminiResponse, fetchNativeWebUpstream } from '../worker/src/native-upstream.js';
import { nativeCapabilities } from '../worker/src/native-capabilities.js';
import { supportsWebChatSearch } from '../worker/src/web-search.js';
import { IMAGE_TOOL } from '../worker/src/web-chat-tools.js';
import { usageObserver } from '../worker/src/metering.js';
import { citedAnswer } from '../worker/src/web-search.js';

const candidate = { baseUrl: 'https://upstream.invalid/v1', apiKey: 'test-key' };

// 1. Provider detection & multimodal capability preservation (including PDF for Google/Gemini).
assert.equal(nativeWebProvider({ ...candidate, upstreamModelId: 'claude-sonnet-5-5' }, { protocol: 'responses' }), 'anthropic');
assert.equal(nativeWebProvider({ ...candidate, upstreamModelId: 'gemini-4-neon' }, { protocol: 'chat' }), 'gemini');
assert.equal(nativeWebProvider({ ...candidate, upstreamModelId: 'gpt-6.2-sol' }, { protocol: 'responses' }), null);
assert.equal(nativeWebProvider({ baseUrl: 'http://upstream.invalid/v1', upstreamModelId: 'claude-sonnet-5-5' }, { protocol: 'chat' }), null);
assert.equal(supportsWebChatSearch({ ...candidate, upstreamModelId: 'claude-sonnet-5-5' }, { protocol: 'chat' }), true);
assert.equal(supportsWebChatSearch({ ...candidate, upstreamModelId: 'gemini-4-neon' }, { protocol: 'chat' }), true);
assert.equal(supportsWebChatSearch({ ...candidate, upstreamModelId: 'gpt-6.2-sol' }, { protocol: 'responses' }), true);
const geminiCaps = nativeCapabilities({ provider: 'Google', modalities: { input: ['text', 'image'], output: ['text'] } }, ['text', 'image', 'pdf']);
assert.deepEqual(geminiCaps, { modalities: { input: ['text', 'image', 'pdf'], output: ['text'] }, attachment: true });

// 2. Anthropic native Messages request + SSE translation (thinking, search, citations, cache write/read billing).
const imgDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
const antReq = buildAnthropicRequest(candidate, {
  model: 'claude-sonnet-5-5',
  messages: [
    { role: 'system', content: 'Be helpful.' },
    { role: 'user', content: [{ type: 'text', text: 'Look at this' }, { type: 'image_url', image_url: { url: imgDataUrl } }] },
  ],
  maxOutput: 8192,
  nativeWebSearch: true,
  imageTool: IMAGE_TOOL,
});
assert.equal(antReq.url, 'https://upstream.invalid/v1/messages');
assert.equal(antReq.headers['x-api-key'], 'test-key');
assert.equal(antReq.body.system, 'Be helpful.');
assert.equal(antReq.body.messages[0].content[1].type, 'image');
assert.equal(antReq.body.messages[0].content[1].source.media_type, 'image/jpeg');
assert.equal(antReq.body.tools[0].type, 'web_search_20250305');
assert.equal(antReq.body.tools[1].name, 'generate_image');

const antSse = [
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":40,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Checking docs..."}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srv_1","name":"web_search"}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result","url":"https://docs.example.com/a","title":"Official Doc"}]}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"Found the answer."}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":35,"server_tool_use":{"web_search_requests":1}}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('');
const antTranslated = translateAnthropicResponse(new Response(antSse, { headers: { 'content-type': 'text/event-stream' } }));
const antOut = await antTranslated.text();
assert.match(antOut, /response\.reasoning_summary_text\.delta/);
assert.match(antOut, /Checking docs\.\.\./);
assert.match(antOut, /response\.web_search_call\.searching/);
assert.match(antOut, /response\.web_search_call\.completed/);
assert.match(antOut, /Found the answer\./);
const antObs = usageObserver();
antObs.push(new TextEncoder().encode(antOut));
const antUsage = antObs.finish();
assert.equal(antObs.complete(), true);
assert.equal(antObs.searchUsed(), true);
assert.equal(antUsage.input_tokens, 160, 'Anthropic total input sums uncached + cache_read + cache_write');
assert.equal(antUsage.input_tokens_details.cached_tokens, 40);
assert.equal(antUsage.input_tokens_details.cache_write_tokens, 20);
assert.equal(antUsage.output_tokens, 35);
assert.equal(antUsage.tool_usage.web_search.num_requests, 1);
const antCompleted = JSON.parse(antOut.trim().split('\n\n').at(-1).replace(/^data: /, '')).response;
assert.match(citedAnswer(antCompleted.output_text, antCompleted), /\[Official Doc\]\(https:\/\/docs\.example\.com\/a\)/);

// 3. Gemini native v1beta request + SSE translation (thoughts + google_search + thinking-inclusive billing).
const gemReq = buildGeminiRequest(candidate, {
  model: 'gemini-4-neon',
  messages: [
    { role: 'system', content: 'System guide.' },
    { role: 'user', content: [{ type: 'text', text: 'Analyze' }, { type: 'image_url', image_url: { url: imgDataUrl } }] },
  ],
  maxOutput: 8192,
  nativeWebSearch: true,
  imageTool: IMAGE_TOOL,
});
assert.equal(gemReq.url, 'https://upstream.invalid/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse');
assert.equal(gemReq.headers['x-goog-api-key'], 'test-key');
assert.equal(gemReq.body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
assert.deepEqual(gemReq.body.tools[0], { google_search: {} });
assert.equal(gemReq.body.tools[1].functionDeclarations[0].parameters.additionalProperties, undefined, 'Gemini schema strips additionalProperties');

const gemSse = [
  'data: {"candidates":[{"content":{"parts":[{"text":"Thinking step...","thought":true}]}}]}\n\n',
  'data: {"candidates":[{"content":{"parts":[{"text":"Live result."}]},"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["latest news"],"groundingChunks":[{"web":{"uri":"https://news.example.com/1","title":"News Item"}}]}}],"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":40,"thoughtsTokenCount":60,"cachedContentTokenCount":50}}\n\n',
].join('');
const gemTranslated = translateGeminiResponse(new Response(gemSse, { headers: { 'content-type': 'text/event-stream' } }));
const gemOut = await gemTranslated.text();
assert.match(gemOut, /Thinking step\.\.\./);
assert.match(gemOut, /response\.web_search_call\.searching/);
assert.match(gemOut, /Live result\./);
const gemObs = usageObserver();
gemObs.push(new TextEncoder().encode(gemOut));
const gemUsage = gemObs.finish();
assert.equal(gemObs.complete(), true);
assert.equal(gemObs.searchUsed(), true);
assert.equal(gemUsage.input_tokens, 200);
assert.equal(gemUsage.input_tokens_details.cached_tokens, 50);
assert.equal(gemUsage.output_tokens, 100, 'Gemini output includes thinking tokens per Google official billing');
assert.equal(gemUsage.tool_usage.web_search.num_requests, 1);
const gemCompleted = JSON.parse(gemOut.trim().split('\n\n').at(-1).replace(/^data: /, '')).response;
assert.match(citedAnswer(gemCompleted.output_text, gemCompleted), /\[News Item\]\(https:\/\/news\.example\.com\/1\)/);

// 4. Fallback behavior when upstream rejects native path or mixed tools.
const origFetch = globalThis.fetch;
try {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    if (seen.length === 1) return new Response('bad request', { status: 400 });
    return new Response(gemSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const retryResult = await fetchNativeWebUpstream(candidate, {
    provider: 'gemini', model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }],
    maxOutput: 4096, nativeWebSearch: true, imageTool: IMAGE_TOOL,
  }, new AbortController().signal);
  assert.equal(retryResult.translated, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.tools.length, 1, 'Gemini retries with google_search only if combining functionDeclarations fails');

  globalThis.fetch = async () => new Response('not found', { status: 404 });
  const fallback = await fetchNativeWebUpstream(candidate, {
    provider: 'anthropic', model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }],
    maxOutput: 4096, nativeWebSearch: true, imageTool: null,
  }, new AbortController().signal);
  assert.equal(fallback, null, '404 on /v1/messages returns null so gateway falls back cleanly to OpenAI chat');
} finally {
  globalThis.fetch = origFetch;
}

// 5. Redirect hygiene: admin links directly to index.html?panel=account; workspace.html redirects immediately.
const adminHtml = fs.readFileSync('admin.html', 'utf8');
assert.doesNotMatch(adminHtml, /workspace\.html#account/);
assert.match(adminHtml, /href="\.\/index\.html\?panel=account"/);
const workspaceHtml = fs.readFileSync('workspace.html', 'utf8');
assert.doesNotMatch(workspaceHtml, /workspace-redirect\.js" defer/);
assert.match(workspaceHtml, /http-equiv="refresh"/);

console.log('Native upstream adapters (Anthropic/Gemini), multimodal PDF, fallback and workspace redirect passed');
