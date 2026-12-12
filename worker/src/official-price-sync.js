import { officialCatalogModel } from './official-pricing.js';

const DOC_ORIGIN = 'https://developers.openai.com';
const GEMINI_PRICING_URL = 'https://aistudio.google.com/docs/pricing';
const MODEL_ID = /^gpt-[a-z0-9][a-z0-9._-]{0,123}$/;
const CLAUDE_ID = /^claude-([a-z]+-\d+(?:-\d+)?)(?:-\d{8})?$/;
const GROK_ID = /^grok-[a-z0-9][a-z0-9._-]{0,122}$/;
const GEMINI_ID = /^gemini-[a-z0-9][a-z0-9._-]{0,120}$/;
const GEMINI_NON_CHAT = /(?:^|-)(?:live|tts|image|transcribe|embedding|robotics|audio|nano-banana|omni|decision)(?:-|$)/i;
export function supportsOfficialSync(id) { return MODEL_ID.test(id) || CLAUDE_ID.test(id) || GROK_ID.test(id) || (GEMINI_ID.test(id) && !GEMINI_NON_CHAT.test(id)); }
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_TTL_MS = 6 * 60 * 60 * 1000;
export const PRICE_AI_MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';

function linesBetween(markdown, heading, nextLevel) {
  const start = markdown.indexOf(heading);
  if (start < 0) return '';
  const content = markdown.slice(start + heading.length);
  const end = content.search(new RegExp(`^#{1,${nextLevel}} `, 'm'));
  return end < 0 ? content : content.slice(0, end);
}

function tokenPrices(section, kind) {
  const table = linesBetween(section, `### ${kind} tokens\n`, 3);
  const values = {};
  for (const line of table.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (cells.length !== 3 || cells[2] !== '1M tokens' || !/^\$\d+(?:\.\d+)?$/.test(cells[1])) continue;
    values[cells[0]] = Number(cells[1].slice(1));
  }
  return values;
}

function positive(value) { return Number.isFinite(value) && value > 0 && value <= 100000; }

export function parseOpenAIModelMarkdown(markdown, expectedId, date = new Date().toISOString().slice(0, 10)) {
  if (!MODEL_ID.test(expectedId) || typeof markdown !== 'string' || markdown.length > 32768 ||
      !markdown.startsWith('# ') || !markdown.includes(`Model ID: \`${expectedId}\``)) return null;
  const idMatches = [...markdown.matchAll(/^Model ID: `([^`]+)`$/gm)];
  if (idMatches.length !== 1 || idMatches[0][1] !== expectedId) return null;
  const name = /^# ([^\n]{1,128})/m.exec(markdown)?.[1];
  const details = linesBetween(markdown, '## Model details\n', 2);
  const endpoints = linesBetween(markdown, '## Endpoints\n', 2);
  const pricing = linesBetween(markdown, '## Pricing\n', 2);
  const input = /^\- Input modalities: ([^\n]+)/m.exec(details)?.[1]?.split(',').map(item => item.trim());
  const output = /^\- Output modalities: ([^\n]+)/m.exec(details)?.[1]?.split(',').map(item => item.trim());
  if (!name || !input?.includes('text') || input.some(item=>!['text','image','audio','video'].includes(item)) || !output?.length || !pricing) return null;
  const source = `${DOC_ORIGIN}/api/docs/models/${expectedId}`;
  const base = { id: expectedId, name, provider: 'OpenAI', modalities: { input, output } };
  if (output.length===1 && output[0]==='image' && /^\| Image generation \| `v1\/images\/generations` \| Supported \|$/m.test(endpoints)) {
    const text = tokenPrices(pricing, 'Text');
    const image = tokenPrices(pricing, 'Image');
    if (![text.Input, text['Cached input'], image.Input, image['Cached input'], image.Output].every(positive)) return null;
    return { ...base, agent: false, imagePrice: { textInput: text.Input, textCached: text['Cached input'],
      imageInput: image.Input, imageCached: image['Cached input'], imageOutput: image.Output,
      source, date, tier: 'default' } };
  }
  if (output.length!==1 || output[0]!=='text' || !/v1\/(responses|chat\/completions)` \| Supported \|/.test(endpoints)) return null;
  const text = tokenPrices(pricing, 'Text');
  const writeFactor = /\bCache\s+writes\s+are\s+billed\s+at\s+([\d.]+)x\s+(?:the\s+)?uncached\s+input\s+token\s+rate/i.exec(pricing);
  const cacheWrite = text['Cache writes'] ?? (positive(text.Input) && writeFactor ? Number((text.Input * Number(writeFactor[1])).toFixed(6)) : NaN);
  if (![text.Input, text['Cached input'], cacheWrite, text.Output].every(positive)) return null;
  const context = Number((/^\- ([\d,]+) context window$/m.exec(details)?.[1] || '').replaceAll(',', ''));
  const maxOutput = Number((/^\- ([\d,]+) max output tokens$/m.exec(details)?.[1] || '').replaceAll(',', ''));
  if (!Number.isSafeInteger(context) || context < 1000 || !Number.isSafeInteger(maxOutput) || maxOutput < 1) return null;
  const parseFactor = raw => (/^double$/i.test(raw) ? 2 : Number(/^[\d.]+/.exec(raw || '')?.[0]));
  const longPriced = /\b(?:prompts|requests)\s+with\s+(?:more\s+than|>)\s*(\d+)K\s+input\s+tokens\s+are\s+priced\s+at\s+([\d.]+)x\s+input(?:\s+and\s+cache\s+rates)?\s+and\s+([\d.]+)x\s+output/i.exec(pricing);
  const longProse = !longPriced && /\b(?:prompts|requests)\s+with\s+more\s+than\s+(\d+)K\s+input\s+tokens,\s+input\s+and\s+cache\s+rates\s+(double|[\d.]+(?:x|\s+times))\s+and\s+output\s+costs?\s+(double|[\d.]+(?:x|\s+times))/i.exec(pricing);
  const longAbsolute = !(longPriced || longProse) && /\bAbove\s+([\d,]+)(K?)\s+input\s+tokens\b[^.\n]*\.\s*Standard\s+input\s+costs?\s+\$(\d+(?:\.\d+)?)\s*,\s*cached\s+input\s+costs?\s+\$(\d+(?:\.\d+)?)\s*,?\s*and\s+output\s+costs?\s+\$(\d+(?:\.\d+)?)/i.exec(pricing);
  if (/(?:prompts|requests)\s+with\s+(?:more\s+than|>)\b|\bmore\s+than\s+\d+K\s+input\s+tokens|\babove\s+[\d,]+K?\s+input\s+tokens/i.test(pricing) && !longPriced && !longProse && !longAbsolute) return null;
  let longThreshold = 10000000, longInput = 1, longOutput = 1;
  if (longPriced || longProse) {
    const long = longPriced || longProse;
    longThreshold = Number(long[1]) * 1000;
    longInput = parseFactor(long[2]);
    longOutput = parseFactor(long[3]);
  } else if (longAbsolute) {
    longThreshold = Number(longAbsolute[1].replaceAll(',', '')) * (longAbsolute[2] ? 1000 : 1);
    longInput = Number((Number(longAbsolute[3]) / text.Input).toFixed(6));
    const longCached = Number((Number(longAbsolute[4]) / text['Cached input']).toFixed(6));
    longOutput = Number((Number(longAbsolute[5]) / text.Output).toFixed(6));
    if (Math.abs(longInput - longCached) > 1e-6) return null;
  }
  if (!Number.isSafeInteger(longThreshold) || longThreshold < 1000 || longThreshold > 10000000 ||
      !positive(longInput) || !positive(longOutput)) return null;
  return { ...base, agent: true, reasoning: /^\- Reasoning token support$/m.test(details),
    limit: { context, output: maxOutput }, price: { tier: 'default', input: text.Input,
      cached: text['Cached input'], write: cacheWrite, output: text.Output,
      longThreshold, longInput, longOutput, source, date } };
}

async function boundedText(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('OFFICIAL_DOC_EMPTY');
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw Error('OFFICIAL_DOC_TOO_LARGE'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

// Read the model's own specification table, never a comparison or fast/batch table.
export function parseClaudeModelMarkdown(markdown, id, date = new Date().toISOString().slice(0, 10)) {
  const match = CLAUDE_ID.exec(id);
  if (!match || typeof markdown !== 'string' || markdown.length > 131072) return null;
  markdown = markdown.replace(/\r\n/g, '\n');
  const source = `https://platform.claude.com/docs/en/models/${match[1]}/overview`;
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(markdown)?.[1] || '';
  const name = /^title: (Claude [^\n]{1,100})$/m.exec(frontmatter)?.[1];
  const modelIds = [...markdown.matchAll(/^Model ID: `([^`]+)`$/gm)];
  if (!name || /^url: ([^\n]+)$/m.exec(frontmatter)?.[1] !== source ||
      modelIds.length !== 1 || modelIds[0][1] !== id) return null;
  const specs = linesBetween(markdown, '## Specifications\n', 2);
  const ids = linesBetween(specs, '### Model IDs\n', 3);
  const pricing = linesBetween(specs, '### Pricing\n', 3);
  const capabilities = linesBetween(specs, '### Capabilities\n', 3);
  // Markdown labels may be links; strip presentation only, retaining their text.
  const plain = value => value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*]/g, '').replace(/\r/g, '');
  const value = (section, label) => {
    const rows = plain(section).split('\n').filter(row => row.trim().startsWith('|'))
      .map(row => row.split('|').slice(1, -1).map(cell => cell.trim()));
    const matches = rows.filter(row => row.length === 2 && row[0] === label);
    return matches.length === 1 ? matches[0][1] : undefined;
  };
  if (!name || value(ids, 'Claude API') !== id || value(capabilities, 'Input → output') !== 'Text and images → text') return null;
  const rate = label => {
    const text = value(pricing, label);
    return /^\$\d+(?:\.\d+)?\s*\/\s*MTok$/.test(text || '') ? Number(text.match(/[\d.]+/)[0]) : NaN;
  };
  const input = rate('Input'), output = rate('Output'), write = rate('5m cache write'), cached = rate('Cache read');
  const tokens = label => {
    const found = /^(\d+(?:\.\d+)?)([KM]?) tokens$/.exec(value(capabilities, label) || '');
    return found ? Number(found[1]) * ({ K: 1000, M: 1000000 }[found[2]] || 1) : NaN;
  };
  const context = tokens('Context window'), maxOutput = tokens('Max output');
  if (![input, output, write, cached].every(positive) || !Number.isSafeInteger(context) || context < 1000 ||
      !Number.isSafeInteger(maxOutput) || maxOutput < 1 || !value(capabilities, 'Thinking')) return null;
  // Ambiguous premium language requires a reviewed parser change, not guessed rates.
  if (/long.context pric|premium.*200|priced differently/i.test(pricing)) return null;
  return { id, name: name.replace(/ Latest$/, ''), provider: 'Anthropic', agent: true,
    reasoning: /Adaptive|Extended/.test(value(capabilities, 'Thinking')),
    modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context, output: maxOutput },
    price: { tier: 'default', input, cached, write, output, longThreshold: 10000000, longInput: 1, longOutput: 1,
      source, date } };
}

export async function fetchClaudeModel(id, fetcher = fetch) {
  const match = CLAUDE_ID.exec(id);
  if (!match) return null;
  const response = await fetcher(`https://platform.claude.com/docs/en/models/${match[1]}/overview.md`,
    { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { accept: 'text/markdown, text/plain' } });
  if (response.status !== 200) { await response.body?.cancel(); return null; }
  return parseClaudeModelMarkdown(await boundedText(response, 131072), id);
}

export async function fetchOpenAIModel(id, fetcher = fetch) {
  if (!MODEL_ID.test(id)) return null;
  const url = `${DOC_ORIGIN}/api/docs/models/${id}.md`;
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(12000),
    headers: { accept: 'text/markdown, text/plain' } });
  if (response.status !== 200) { await response.body?.cancel(); return null; }
  return parseOpenAIModelMarkdown(await boundedText(response, 32768), id);
}

// Each exact model owns its price table. Relay aliases and comparison prices
// cannot establish a billable model, even when they resemble an official name.
export function parseGrokModelMarkdown(markdown, id, date = new Date().toISOString().slice(0, 10)) {
  if (!GROK_ID.test(id) || typeof markdown !== 'string' || markdown.length > 32768) return null;
  markdown = markdown.replace(/\r\n/g, '\n');
  const name = /^# (Grok [^\n]{1,100})$/m.exec(markdown)?.[1];
  const overview = linesBetween(markdown, '## At a glance\n', 2);
  const ids = [...overview.matchAll(/^\- \*\*Model name:\*\* `([^`]+)`$/gm)];
  const modalities = /^\- \*\*Modalities:\*\* (text(?:, image)?) → text$/m.exec(overview)?.[1];
  const context = Number((/^\- \*\*Context window:\*\* ([\d,]+) tokens$/m.exec(overview)?.[1] || '').replaceAll(',', ''));
  const capabilities = linesBetween(markdown, '## Capabilities\n', 2);
  const reasoning = /^\- \*\*Reasoning:\*\* (Yes|No)$/m.exec(capabilities)?.[1];
  if (!name || ids.length !== 1 || ids[0][1] !== id || !modalities || !reasoning ||
      !Number.isSafeInteger(context) || context < 1000 || !/^\- \*\*Function calling:\*\* Yes$/m.test(capabilities)) return null;
  const pricing = linesBetween(markdown, '## Pricing\n', 2);
  const rows = pricing.split('\n').filter(line=>line.startsWith('|')).map(line=>line.split('|').slice(1,-1).map(cell=>cell.trim()));
  const header = rows[0];
  const threshold = /^< (\d+)k prompt tokens \(per 1M tokens\)$/.exec(header?.[1] || '');
  if (header?.length !== 3 || header[0] !== 'Type' || !threshold ||
      header[2] !== `≥ ${threshold[1]}k prompt tokens (per 1M tokens)`) return null;
  const longThreshold = Number(threshold[1]) * 1000;
  if (!Number.isSafeInteger(longThreshold) || longThreshold < 1000 || longThreshold > context ||
      !pricing.includes(`Requests whose prompt reaches ${threshold[1]}k tokens are billed at the higher rate for all tokens in the request.`)) return null;
  const rate = label=>{
    const matches=rows.filter(row=>row[0]===label);
    if(matches.length!==1 || matches[0].length!==3 || matches[0].slice(1).some(cell=>!/^\$\d+(?:\.\d+)?$/.test(cell))) return null;
    const values=matches[0].slice(1).map(cell=>Number(cell.slice(1)));
    return values.every(positive)?values:null;
  };
  const input=rate('Input'),cached=rate('Cached input'),output=rate('Output');
  if(!input||!cached||!output||input[1]<input[0]||output[1]<output[0]||
      Math.abs(input[1]/input[0]-cached[1]/cached[0])>1e-9 ||
      rows.some(row=>!['Type','---','Input','Cached input','Output'].includes(row[0]))) return null;
  // The current official page provides context, but no maximum output. Do not
  // fabricate a native-client output limit from the context window.
  const maxOutput=Number((/^\- \*\*Max output:\*\* ([\d,]+) tokens$/m.exec(overview)?.[1]||'').replaceAll(',',''));
  if(maxOutput && (!Number.isSafeInteger(maxOutput)||maxOutput<1||maxOutput>context))return null;
  const knownLimit=officialCatalogModel(id)?.limit;
  const limit=maxOutput?{context,output:maxOutput}:knownLimit?.context===context?knownLimit:null;
  return {id,name,provider:'xAI',agent:true,reasoning:reasoning==='Yes',contextWindow:context,
    modalities:{input:modalities.split(', '),output:['text']},...(limit?{limit}:{}),
    price:{tier:'default',input:input[0],cached:cached[0],write:0,output:output[0],longThreshold,longThresholdInclusive:true,
      longInput:input[1]/input[0],longOutput:output[1]/output[0],source:`https://docs.x.ai/developers/models/${id}`,date}};
}

export async function fetchGrokModel(id, fetcher = fetch) {
  if (!GROK_ID.test(id)) return null;
  const response=await fetcher(`https://docs.x.ai/developers/models/${id}.md`,
    // xAI's .md endpoint returns 404 when Accept includes text/markdown.
    {redirect:'manual',signal:AbortSignal.timeout(12000),headers:{accept:'text/plain'}});
  if(response.status!==200){await response.body?.cancel();return null;}
  return parseGrokModelMarkdown(await boundedText(response,32768),id);
}

function parseGeminiPaidCell(raw, date) {
  const text = String(raw || '').replace(/\r/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const dated = /\$(\d+(?:\.\d+)?)\s+through\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})[\s\S]*?\$(\d+(?:\.\d+)?)\s+starting\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/i.exec(text);
  if (dated) {
    const nowMs = Date.parse(date + 'T00:00:00Z'), startMs = Date.parse(dated[4] + ' UTC');
    if (!Number.isFinite(nowMs) || !Number.isFinite(startMs)) return null;
    const base = Number(nowMs >= startMs ? dated[3] : dated[1]);
    return positive(base) ? { base, longThreshold: 10000000, longRate: base } : null;
  }
  const tiered = /\$(\d+(?:\.\d+)?)\s*,\s*prompts\s*<=\s*(\d+)k\s*tokens[\s\S]*?\$(\d+(?:\.\d+)?)\s*,\s*prompts\s*>\s*(\d+)k/i.exec(text);
  if (tiered && tiered[2] === tiered[4]) {
    const base = Number(tiered[1]), longRate = Number(tiered[3]), longThreshold = Number(tiered[2]) * 1000;
    if (!positive(base) || !positive(longRate) || longRate < base || !Number.isSafeInteger(longThreshold) || longThreshold < 1000) return null;
    return { base, longThreshold, longRate };
  }
  if (/prompts\s*(?:<=|>)|\bthrough\b|\bstarting\b/i.test(text)) return null;
  const flat = /^\$(\d+(?:\.\d+)?)\b/.exec(text);
  if (!flat) return null;
  const base = Number(flat[1]);
  return nonNegative(base) ? { base, longThreshold: 10000000, longRate: base } : null;
}

export function parseGeminiPricingMarkdown(markdown, id, date = new Date().toISOString().slice(0, 10)) {
  if (!GEMINI_ID.test(id) || GEMINI_NON_CHAT.test(id) || typeof markdown !== 'string' || markdown.length > 512000) return null;
  const normalized = markdown.replace(/\r\n/g, '\n');
  const sections = normalized.split(/(?=^## )/m).filter(s => s.startsWith('## '));
  const idToken = '`' + id + '`';
  const matched = sections.filter(sec => {
    const hrAt = sec.indexOf('{% hr /%}');
    const tabsAt = sec.indexOf('{% tabs %}');
    const cut = hrAt > 0 ? hrAt : tabsAt > 0 ? tabsAt : 600;
    return sec.slice(0, cut).includes(idToken);
  });
  if (matched.length !== 1) return null;
  const section = matched[0];
  const headingLine = /^## ([^\n]+)/.exec(section)?.[1] || '';
  const anchor = /\{%\s*id="([^"]+)"\s*%\}/.exec(headingLine)?.[1] || id;
  const name = headingLine.replace(/\{%[\s\S]*?%\}/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim().slice(0, 128);
  const stdMatch = /\{%\s*tab\s+title="Standard"\s*%\}([\s\S]*?)\{%\s*\/tab\s*%\}/.exec(section);
  if (!name || !stdMatch) return null;
  const tableMatch = /\{%\s*table\s*%\}([\s\S]*?)\{%\s*\/table\s*%\}/.exec(stdMatch[1]);
  if (!tableMatch) return null;
  const rows = tableMatch[1].split(/\n\s*---\s*\n/).map(block => {
    const cols = [];
    for (const part of block.split(/\n\s*\* /)) {
      const cleaned = part.replace(/^\s*\* /, '').trim();
      if (cleaned) cols.push(cleaned);
    }
    return cols;
  }).filter(cols => cols.length >= 3);
  const findPaid = prefix => {
    const hits = rows.filter(cols => cols[0].toLowerCase().startsWith(prefix.toLowerCase()));
    return hits.length === 1 ? hits[0][2] : null;
  };
  const inputRaw = findPaid('Input price'), outputRaw = findPaid('Output price'), cacheRaw = findPaid('Context caching price');
  const input = parseGeminiPaidCell(inputRaw, date), output = parseGeminiPaidCell(outputRaw, date);
  if (!input || !output || !positive(input.base) || !positive(output.base)) return null;
  const cached = cacheRaw ? parseGeminiPaidCell(cacheRaw, date) : { base: 0, longThreshold: input.longThreshold, longRate: 0 };
  if (!cached || !nonNegative(cached.base)) return null;
  if (input.longThreshold !== output.longThreshold) return null;
  const longThreshold = input.longThreshold;
  const longInput = longThreshold < 10000000 ? input.longRate / input.base : 1;
  const longOutput = longThreshold < 10000000 ? output.longRate / output.base : 1;
  if (longThreshold < 10000000 && cached.base > 0 && cached.longThreshold === longThreshold && Math.abs(cached.longRate / cached.base - longInput) > 1e-6) return null;
  const known = officialCatalogModel(id);
  const limit = known?.limit || { context: 1048576, output: 65536 };
  return {
    id, name, provider: 'Google', agent: true, reasoning: true,
    modalities: { input: ['text', 'image'], output: ['text'] }, limit,
    price: { tier: 'default', input: input.base, cached: cached.base, write: 0, output: output.base, longThreshold, longInput, longOutput, source: `${GEMINI_PRICING_URL}#${anchor}`, date }
  };
}

export async function fetchGeminiModel(id, fetcher = fetch, docCache = null) {
  if (!GEMINI_ID.test(id) || GEMINI_NON_CHAT.test(id)) return null;
  let markdown = docCache?.get(GEMINI_PRICING_URL);
  if (markdown === undefined) {
    const response = await fetcher(`${GEMINI_PRICING_URL}.md`, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { accept: 'text/plain, text/markdown' } });
    if (response.status !== 200) { await response.body?.cancel(); docCache?.set(GEMINI_PRICING_URL, null); return null; }
    markdown = await boundedText(response, 512000);
    docCache?.set(GEMINI_PRICING_URL, markdown);
  }
  return markdown ? parseGeminiPricingMarkdown(markdown, id) : null;
}

function recent(timestamp, maximumAgeMs) {
  const time = Date.parse((timestamp || '').replace(' ', 'T') + 'Z');
  return Number.isFinite(time) && time <= Date.now() && Date.now() - time < maximumAgeMs;
}

function dollarAppearsInDoc(markdown, value) {
  if (!Number.isFinite(value) || value < 0) return false;
  if (value === 0) return true;
  const matches = markdown.match(/\$\d+(?:\.\d+)?/g) || [];
  return matches.some(token => Math.abs(Number(token.slice(1)) - value) <= 1e-9);
}

function nonNegative(value) { return Number.isFinite(value) && value >= 0 && value <= 100000; }

function writeGroundedInDoc(markdown, write, input) {
  if (dollarAppearsInDoc(markdown, write)) return true;
  if (!positive(input) || !positive(write)) return false;
  const factors = [...markdown.matchAll(/(\d+(?:\.\d+)?)x\b/gi)];
  return factors.some(m => Math.abs(input * Number(m[1]) - write) <= 1e-6);
}

function parseAiJson(raw) {
  const text = raw?.choices?.[0]?.message?.content ?? raw?.response;
  if (text && typeof text === 'object') return text;
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {}
  }
  return null;
}

export async function extractOfficialModelWithAI(env, markdown, expectedId, { source, provider, date = new Date().toISOString().slice(0, 10) }) {
  if (!env?.AI || env.PRICE_AI_SYNC_ENABLED === '0' || typeof markdown !== 'string' || !markdown.includes(`\`${expectedId}\``)) return null;
  const excerpt = markdown.slice(0, 24000);
  let timer;
  try {
    const inference = env.AI.run(PRICE_AI_MODEL, {
      messages: [
        { role: 'system', content: 'Extract official API pricing and limits for the exact requested model ID from the provided vendor markdown document. Return ONLY a JSON object with no markdown fences or extra prose. For text/chat models: {"kind":"text","id":"<exact_id>","name":"<display_name>","reasoning":true|false,"inputModalities":["text"],"context":<int>,"maxOutput":<int|null>,"input":<num>,"cached":<num>,"write":<num>,"output":<num>,"longThreshold":<int>,"longInput":<num>,"longOutput":<num>,"longInputPrice":<num|null>,"longOutputPrice":<num|null>}. For image-only models: {"kind":"image","id":"<exact_id>","name":"<display_name>","textInput":<num>,"textCached":<num>,"imageInput":<num>,"imageCached":<num>,"imageOutput":<num>}. All prices are Standard USD per 1M tokens. If cache write is stated as a multiplier (e.g. 1.25x input), set write = input * multiplier. Use longThreshold=10000000, longInput=1, longOutput=1 when there is no long-context surcharge; if long-context prices are stated as absolute dollar rates, also include longInputPrice and longOutputPrice. If the exact model ID or required standard prices are missing or ambiguous, return {"kind":"none"}.' },
        { role: 'user', content: `Exact Model ID: ${expectedId}\nProvider: ${provider}\n\n${excerpt}` }
      ],
      max_tokens: 768,
      temperature: 0,
      response_format: { type: 'json_object' }
    });
    const raw = await Promise.race([inference, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('PRICE_AI_TIMEOUT')), 25000); })]);
    const data = parseAiJson(raw);
    if (!data || data.id !== expectedId) return null;
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 128) : expectedId;
    if (data.kind === 'image') {
      const nums = [data.textInput, data.textCached, data.imageInput, data.imageCached, data.imageOutput].map(Number);
      if (!nums.every(positive) || !nums.every(n => dollarAppearsInDoc(markdown, n))) return null;
      return { id: expectedId, name, provider, agent: false, modalities: { input: ['text', 'image'], output: ['image'] },
        imagePrice: { textInput: nums[0], textCached: nums[1], imageInput: nums[2], imageCached: nums[3], imageOutput: nums[4], source, date, tier: 'default', parser: 'workers_ai' } };
    }
    if (data.kind !== 'text') return null;
    const input = Number(data.input), output = Number(data.output), cached = Number(data.cached ?? 0), write = Number(data.write ?? 0);
    if (!positive(input) || !positive(output) || !nonNegative(cached) || !nonNegative(write)) return null;
    if (![input, output, cached].every(n => dollarAppearsInDoc(markdown, n)) || !writeGroundedInDoc(markdown, write, input)) return null;
    const longThreshold = Number(data.longThreshold ?? 10000000);
    let longInput = Number(data.longInput ?? 1), longOutput = Number(data.longOutput ?? 1);
    if (data.longInputPrice != null && data.longOutputPrice != null) {
      const liPrice = Number(data.longInputPrice), loPrice = Number(data.longOutputPrice);
      if (!dollarAppearsInDoc(markdown, liPrice) || !dollarAppearsInDoc(markdown, loPrice)) return null;
      longInput = Number((liPrice / input).toFixed(6));
      longOutput = Number((loPrice / output).toFixed(6));
    }
    if (!Number.isSafeInteger(longThreshold) || longThreshold < 1000 || longThreshold > 10000000 || !positive(longInput) || !positive(longOutput) || longInput < 1 || longOutput < 1 || longInput > 100 || longOutput > 100) return null;
    const context = Number(data.context);
    const maxOutput = data.maxOutput === null || data.maxOutput === undefined ? null : Number(data.maxOutput);
    if (!Number.isSafeInteger(context) || context < 1000 || context > 10000000) return null;
    if (maxOutput !== null && (!Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > context)) return null;
    const allowedIn = ['text', 'image', 'audio', 'video', 'pdf'];
    const rawIn = Array.isArray(data.inputModalities) ? data.inputModalities.filter(x => allowedIn.includes(x)) : ['text'];
    const inputModalities = rawIn.includes('text') ? [...new Set(rawIn)] : ['text', ...new Set(rawIn)];
    const knownLimit = officialCatalogModel(expectedId)?.limit;
    const limit = maxOutput ? { context, output: maxOutput } : knownLimit?.context === context ? knownLimit : undefined;
    return { id: expectedId, name, provider, agent: true, reasoning: data.reasoning === true,
      modalities: { input: inputModalities, output: ['text'] }, ...(limit ? { limit } : {}),
      price: { tier: 'default', input, cached, write, output, longThreshold, longInput, longOutput, source, date, parser: 'workers_ai' } };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOfficialWithFallback(env, id, fetcher = fetch, docCache = null) {
  if (CLAUDE_ID.test(id)) {
    const match = CLAUDE_ID.exec(id);
    const source = `https://platform.claude.com/docs/en/models/${match[1]}/overview`;
    const response = await fetcher(`${source}.md`, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { accept: 'text/markdown, text/plain' } });
    if (response.status !== 200) { await response.body?.cancel(); return null; }
    const markdown = await boundedText(response, 131072);
    return parseClaudeModelMarkdown(markdown, id) || await extractOfficialModelWithAI(env, markdown, id, { source, provider: 'Anthropic' });
  }
  if (GROK_ID.test(id)) {
    const source = `https://docs.x.ai/developers/models/${id}`;
    const response = await fetcher(`${source}.md`, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { accept: 'text/plain' } });
    if (response.status !== 200) { await response.body?.cancel(); return null; }
    const markdown = await boundedText(response, 65536);
    return parseGrokModelMarkdown(markdown, id) || await extractOfficialModelWithAI(env, markdown, id, { source, provider: 'xAI' });
  }
  if (GEMINI_ID.test(id) && !GEMINI_NON_CHAT.test(id)) {
    let markdown = docCache?.get(GEMINI_PRICING_URL);
    if (markdown === undefined) {
      const response = await fetcher(`${GEMINI_PRICING_URL}.md`, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { accept: 'text/plain, text/markdown' } });
      if (response.status !== 200) { await response.body?.cancel(); docCache?.set(GEMINI_PRICING_URL, null); return null; }
      markdown = await boundedText(response, 512000);
      docCache?.set(GEMINI_PRICING_URL, markdown);
    }
    if (!markdown) return null;
    const parsed = parseGeminiPricingMarkdown(markdown, id);
    if (parsed) return parsed;
    const section = markdown.replace(/\r\n/g, '\n').split(/(?=^## )/m).find(s => { const hr = s.indexOf('{% hr /%}'); return (hr > 0 ? s.slice(0, hr) : s.slice(0, 600)).includes('`' + id + '`'); });
    return section ? await extractOfficialModelWithAI(env, section, id, { source: `${GEMINI_PRICING_URL}#${id}`, provider: 'Google' }) : null;
  }
  if (MODEL_ID.test(id)) {
    const source = `${DOC_ORIGIN}/api/docs/models/${id}`;
    const response = await fetcher(`${source}.md`, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { accept: 'text/markdown, text/plain' } });
    if (response.status !== 200) { await response.body?.cancel(); return null; }
    const markdown = await boundedText(response, 131072);
    return parseOpenAIModelMarkdown(markdown, id) || await extractOfficialModelWithAI(env, markdown, id, { source, provider: 'OpenAI' });
  }
  return null;
}

function priceFields(model) {
  const price = model.agent ? model.price : model.imagePrice;
  if (!price) return null;
  const { date, source, parser, ...rates } = price;
  return JSON.stringify(rates);
}

async function updatePublishedPrices(env, model) {
  const price = model.agent ? model.price : model.imagePrice;
  if (model.agent) {
    const current = await env.DB.prepare('SELECT price_json FROM model_catalog WHERE id=? AND archived=0').bind(model.id).first();
    if (current && priceFields({ agent: true, price: JSON.parse(current.price_json) }) !== priceFields(model)) {
      await env.DB.prepare('UPDATE model_catalog SET price_json=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND archived=0').bind(JSON.stringify(price), model.id).run();
      try { await env.DB.prepare('INSERT INTO security_audit(id,account_id,event,metadata) VALUES(?,NULL,?,?)').bind(crypto.randomUUID(), 'official_price_auto_updated', JSON.stringify({ model: model.id, price })).run(); } catch {}
    }
  } else {
    const routes = (await env.DB.prepare('SELECT model_id,price_json FROM image_model_routes WHERE billing_model_id=?').bind(model.id).all()).results || [];
    for (const route of routes) {
      if (priceFields({ agent: false, imagePrice: JSON.parse(route.price_json) }) !== priceFields(model)) {
        await env.DB.prepare('UPDATE image_model_routes SET price_json=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE model_id=?').bind(JSON.stringify(price), route.model_id).run();
        try { await env.DB.prepare('INSERT INTO security_audit(id,account_id,event,metadata) VALUES(?,NULL,?,?)').bind(crypto.randomUUID(), 'official_price_auto_updated', JSON.stringify({ model: route.model_id, billingModel: model.id, price })).run(); } catch {}
      }
    }
  }
}

export async function verifiedOfficialModel(env, id, { force = false, fetcher = fetch, verification, docCache = null } = {}) {
  const state = (status, checkedAt = null) => { if (verification) Object.assign(verification, {status, checkedAt}); };
  const known = officialCatalogModel(id);
  if (!supportsOfficialSync(id)) { state(known ? 'pinned' : 'unverified'); return known; }
  const cached = await env.DB.prepare('SELECT model_json,fetched_at FROM official_model_cache WHERE model_id=?').bind(id).first();
  if (!force && recent(cached?.fetched_at, DAY_MS)) { state('cached', cached.fetched_at); return JSON.parse(cached.model_json); }
  if (!force && known && !cached) { state('pinned'); return known; }
  let verified = null;
  try { verified = await fetchOfficialWithFallback(env, id, fetcher, docCache); } catch { /* Retain the last verified price. */ }
  if (!verified) {
    const fallback = cached && recent(cached.fetched_at, 7 * DAY_MS) ? JSON.parse(cached.model_json) : known;
    state(fallback ? 'retained' : 'unverified', cached?.fetched_at || null);
    return fallback;
  }
  await env.DB.prepare(`INSERT INTO official_model_cache(model_id,model_json,fetched_at) VALUES(?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(model_id) DO UPDATE SET model_json=excluded.model_json,fetched_at=CURRENT_TIMESTAMP`).bind(id, JSON.stringify(verified)).run();
  await updatePublishedPrices(env, verified);
  state('verified', new Date().toISOString());
  return verified;
}

export async function refreshCachedOfficialPrices(env, { now = Date.now(), fetcher = fetch } = {}) {
  // Prioritize active published models (6h freshness) so live prices never wait behind
  // inactive cached models; rotate remaining cached IDs in bounded batches of 5 (24h).
  const cached = (await env.DB.prepare('SELECT model_id,model_json,fetched_at FROM official_model_cache ORDER BY model_id LIMIT 100').all()).results || [];
  const cachedById = new Map(cached.map(row => [row.model_id, row]));
  const publishedRows = (await env.DB.prepare(`SELECT id AS model_id FROM model_catalog WHERE archived=0 AND enabled=1
    UNION SELECT billing_model_id AS model_id FROM image_model_routes WHERE enabled=1 ORDER BY model_id LIMIT 100`).all()).results || [];
  const activeIds = new Set(publishedRows.map(row => row.model_id).filter(supportsOfficialSync));
  const activeDue = [...activeIds].sort().map(id => cachedById.get(id) || { model_id: id, model_json: null, fetched_at: null })
    .filter(row => !recent(row.fetched_at, ACTIVE_TTL_MS)).slice(0, 5);
  const inactiveCandidates = cached.filter(row => !activeIds.has(row.model_id) && supportsOfficialSync(row.model_id))
    .sort((a, b) => a.model_id.localeCompare(b.model_id));
  let inactiveDue = [];
  if (inactiveCandidates.length) {
    const offset = Math.floor(now / 3600000) * 5 % inactiveCandidates.length;
    inactiveDue = Array.from({ length: Math.min(5, inactiveCandidates.length) }, (_, i) => inactiveCandidates[(offset + i) % inactiveCandidates.length])
      .filter(row => !recent(row.fetched_at, DAY_MS));
  }
  const rows = [...activeDue, ...inactiveDue].slice(0, 8);
  if (!rows.length) return { checked: 0, updated: 0 };
  const docCache = new Map();
  let updated = 0;
  for (const row of rows) {
    let after;
    try { after = await verifiedOfficialModel(env, row.model_id, { force: true, fetcher, docCache }); } catch { continue; }
    const before = row.model_json ? JSON.parse(row.model_json) : officialCatalogModel(row.model_id);
    if (after && (!before || priceFields(after) !== priceFields(before))) updated++;
  }
  return { checked: rows.length, updated };
}

export async function syncActiveOfficialPrices(env, { fetcher = fetch } = {}) {
  const publishedRows = (await env.DB.prepare(`SELECT id AS model_id FROM model_catalog WHERE archived=0 AND enabled=1
    UNION SELECT billing_model_id AS model_id FROM image_model_routes WHERE enabled=1 ORDER BY model_id LIMIT 20`).all()).results || [];
  const ids = [...new Set(publishedRows.map(r => r.model_id).filter(supportsOfficialSync))];
  const models = [];
  const docCache = new Map();
  let updated = 0;
  for (const id of ids) {
    const beforeRow = await env.DB.prepare('SELECT model_json FROM official_model_cache WHERE model_id=?').bind(id).first();
    const before = beforeRow ? JSON.parse(beforeRow.model_json) : officialCatalogModel(id);
    const verification = {};
    const after = await verifiedOfficialModel(env, id, { force: true, fetcher, verification, docCache });
    const changed = Boolean(after && (!before || priceFields(after) !== priceFields(before)));
    if (changed) updated++;
    models.push({ id, status: verification.status, changed, parser: (after?.price || after?.imagePrice)?.parser || 'deterministic', date: (after?.price || after?.imagePrice)?.date || null });
  }
  return { checked: ids.length, updated, models };
}
