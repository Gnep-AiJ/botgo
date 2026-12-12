import { supportsWebSearch, supportsWebChatSearch, searchUsage, searchWasUsed, isAllowedDesktopTool, hasDesktopSearchTool } from './web-search.js';
import { nativeWebProvider, fetchNativeWebUpstream } from './native-upstream.js';
import { officialModel } from './official-pricing.js';
import { NATIVE_REQUEST_MAX_BYTES } from './native-capabilities.js';
import { WEB_CHAT_VISION_PAYLOAD_LIMIT } from './web-chat-attachments.js';
// Standard OpenAI API rate snapshot, USD per million tokens, 2026-09-12.
export const MODEL_SEEDS = [
  ['gpt-5.6-sol','GPT-5.6 Sol',4,.4,5,20],
  ['gpt-5.6-terra','GPT-5.6 Terra',2,.2,2.5,12],
  ['gpt-5.6-luna','GPT-5.6 Luna',.2,.02,.25,1.2],
  ['gpt-5.5','GPT-5.5',5,.5,5,30],
  ['gpt-6-astra','GPT-6 Astra',10,1,12.5,50],
  ['gpt-6-sol','GPT-6 Sol',2,.2,2.5,10],
  ['gpt-6-luna','GPT-6 Luna',.1,.01,.125,.5]
].map(([id,name,input,cached,write,output]) => ({id,name,price:{input,cached,write,output,longThreshold:272000,longInput:2,longOutput:1.5,source:'https://developers.openai.com/api/docs/pricing',date:id==='gpt-6-sol'||id==='gpt-6-luna'?'2026-09-22':'2026-09-12',tier:'default'}}));

export const AUTO_REVIEW_MODEL_ID = 'codex-auto-review';
// Abandoned holds are swept on this cron; it must stay listed in wrangler.jsonc.
export const HOLD_SWEEP_CRON = '*/5 * * * *';
// Admission estimate for output when the balance cannot cover the worst case.
const ESTIMATE_OUTPUT_TOKENS = 8192;
// Tokenizers average ~4 bytes per token for English and ~3 for CJK text; 3.5
// keeps admission close to real cost without crossing long-context premiums.
const ESTIMATE_BYTES_PER_TOKEN = 3.5;
const ESTIMATE_BINARY_PART_TOKENS = 4096;
const BINARY_PART_TYPES = ['file','input_file','image_url','input_image','input_audio','audio','input_video','video'];
const yuan = micros => '¥'+(Math.max(0,Math.floor(micros/10000))/100).toFixed(2);
export const AUTO_REVIEW_BILLING_MODEL_ID = 'gpt-5.6-luna';

export const reply = (body,status=200) => body?.error?requestError(body.error,status,body.code||'REQUEST_REJECTED'):Response.json(body,{status,headers:{'cache-control':'no-store'}});
export function requestError(error,status,code,retryable=false,requestId=crypto.randomUUID()) {
  return Response.json({error,code,retryable,requestId},{status,headers:{'cache-control':'no-store','x-botgo-request-id':requestId,...(retryable?{'retry-after':'2'}:{})}});
}
export async function catalog(env) {
  const [rows,settings] = await Promise.all([
    env.DB.prepare("SELECT * FROM model_catalog WHERE id NOT IN ('gpt-5.4','codex-auto-review') AND archived=0 ORDER BY rowid").all(),
    env.DB.prepare('SELECT * FROM metering_settings WHERE id=1').first()
  ]);
  return {models:(rows.results||[]).map(r=>({...r,price:JSON.parse(r.price_json)})),settings};
}
export function publicCatalog({models,settings},capabilities={}) {
  return {defaultModel:settings.default_model,capabilities:{autoReview:capabilities.autoReview===true},models:models.filter(m=>m.id!==AUTO_REVIEW_MODEL_ID).map(m=>({id:m.id,name:m.name,enabled:!!m.enabled,web:!!m.web_enabled,agent:!!m.agent_enabled,price:m.price,multiplier:(m.multiplier_ppm??settings.multiplier_ppm)/1e6,usdCny:settings.usd_cny_ppm/1e6}))};
}
export async function autoReviewCapability(env,data) {
  if(env.AUTO_REVIEW_ENABLED!=='1')return false;
  const reviewer=data.models.find(model=>model.id===AUTO_REVIEW_BILLING_MODEL_ID);
  if(!reviewer?.enabled||!reviewer.agent_enabled)return false;
  const proof=await env.DB.prepare(`SELECT p.status FROM upstream_route_probes p JOIN upstream_profiles u ON u.id=p.profile_id
    WHERE p.channel='desktop_codex' AND p.model_id=? AND u.base_url<>'' AND p.status='ok' AND p.metering_verified=1 AND p.tested_at>datetime('now','-1 day')
    AND (EXISTS(SELECT 1 FROM upstream_route_members r WHERE r.profile_id=p.profile_id AND r.channel=p.channel AND r.model_id=p.model_id AND r.enabled=1)
      OR EXISTS(SELECT 1 FROM upstream_routes r WHERE r.profile_id=p.profile_id AND r.channel=p.channel)) LIMIT 1`).bind(reviewer.upstream_id).first();
  return Boolean(proof);
}
export function normalizedUsage(usage) {
  if (!usage) throw new Error('MISSING_USAGE');
  const input=usage.input_tokens??usage.prompt_tokens;
  const output=usage.output_tokens??usage.completion_tokens;
  const details=usage.input_tokens_details??usage.prompt_tokens_details??{};
  const cached=details.cached_tokens??0;
  const explicitWrite=details.cache_write_tokens??details.cache_creation_input_tokens;
  const fallbackWrite=explicitWrite===undefined&&Number.isSafeInteger(usage.cache_creation_input_tokens)&&usage.cache_creation_input_tokens>=0&&cached+usage.cache_creation_input_tokens<=input?usage.cache_creation_input_tokens:0;
  const write=explicitWrite??fallbackWrite;
  if (![input,output,cached,write].every(n=>Number.isSafeInteger(n)&&n>=0) || cached+write>input) throw new Error('INVALID_USAGE');
  return {input,output,cached,write};
}
export function costMicros(usage,snapshot) {
  const {input,output,cached,write}=normalizedUsage(usage);
  const p=snapshot.price, long=p.longThresholdInclusive===true?input>=p.longThreshold:input>p.longThreshold;
  // Rates have up to six decimals; BigInt avoids float drift in tiny charges.
  const rate=n=>BigInt(Math.round(n*1e6));
  const inFactor=rate(long?p.longInput:1), outFactor=rate(long?p.longOutput:1);
  const sum=(BigInt(input-cached-write)*rate(p.input)+BigInt(cached)*rate(p.cached)+BigInt(write)*rate(p.write))*inFactor+BigInt(output)*rate(p.output)*outFactor;
  const numerator=sum*BigInt(snapshot.multiplierPpm)*BigInt(snapshot.usdCnyPpm);
  const denominator=10n**24n;
  const result=(numerator+denominator-1n)/denominator;
  if(result>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('COST_OVERFLOW');
  return Number(result);
}
export function imageCostMicros(usage,snapshot) {
  if(!usage||!Number.isSafeInteger(usage.input_tokens)||usage.input_tokens<0||!Number.isSafeInteger(usage.output_tokens)||usage.output_tokens<0)throw new Error('INVALID_IMAGE_USAGE');
  const input=usage.input_tokens_details||{},output=usage.output_tokens_details||{};
  const textInput=input.text_tokens??usage.input_tokens,imageInput=input.image_tokens??0,cachedText=input.cached_tokens??0;
  const outputImage=output.image_tokens??usage.output_tokens;
  if(![textInput,imageInput,cachedText,outputImage].every(n=>Number.isSafeInteger(n)&&n>=0)||textInput+imageInput>usage.input_tokens||cachedText>textInput||outputImage>usage.output_tokens)throw new Error('INVALID_IMAGE_USAGE');
  const p=snapshot.price,rate=n=>BigInt(Math.round(n*1e6));
  const sum=BigInt(textInput-cachedText)*rate(p.textInput)+BigInt(cachedText)*rate(p.textCached)+BigInt(imageInput)*rate(p.imageInput)+BigInt(outputImage)*rate(p.imageOutput);
  const numerator=sum*BigInt(snapshot.multiplierPpm)*BigInt(snapshot.usdCnyPpm),denominator=10n**18n;
  const result=(numerator+denominator-1n)/denominator;
  if(result>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('COST_OVERFLOW');
  return Number(result);
}
export function usageObserver() {
  let buffer='',usage=null,invalid=false,failed=false,terminalSeen=false,firstEventAt=null,searched=false;
  const decoder=new TextDecoder();
  function line(value) {
    if(!value.startsWith('data:'))return;
    const data=value.slice(5).trim();if(!data)return;if(data==='[DONE]'){terminalSeen=true;return;}
    try {const item=JSON.parse(data);if(item.error||['error','response.failed','response.incomplete'].includes(item.type))failed=true;
      if(item.type==='response.completed')terminalSeen=true;
      if(item.type==='response.web_search_call.completed'||searchWasUsed(item.response))searched=true;
      if(firstEventAt===null&&(item.choices?.some(c=>c.delta?.content||c.delta?.reasoning_content||c.delta?.tool_calls?.length)||/^response\.(output_text|reasoning.*|function_call_arguments)\.delta$/.test(item.type||'')||item.type==='response.output_item.added'&&item.item?.type==='function_call'))firstEventAt=Date.now();
      const terminal=!item.type||['response.completed','response.incomplete','response.failed'].includes(item.type);const candidate=terminal?(item.usage??item.response?.usage):null;if(candidate){normalizedUsage(candidate);const search=searchUsage(item.response);usage=search?{...candidate,tool_usage:{web_search:search}}:candidate;}}
    catch {invalid=true;}
  }
  return {
    push(bytes){buffer+=decoder.decode(bytes,{stream:true});let pos;while((pos=buffer.indexOf('\n'))>=0){line(buffer.slice(0,pos).replace(/\r$/,''));buffer=buffer.slice(pos+1);}if(buffer.length>2*1024*1024)throw new Error('SSE_FRAME_TOO_LARGE');},
    finish(){buffer+=decoder.decode();if(buffer)line(buffer);return invalid?null:usage;},
    latest(){return invalid?null:usage;},
    failed(){return failed||invalid;},
    complete(){return terminalSeen;},
    firstEventAt(){return firstEventAt;},
    searchUsed(){return searched;}
  };
}
export async function settle(env,id,usage,snapshot,state='completed',blockRoute=true,reviewReason=null) {
  let cost=0;
  try {if(usage)cost=costMicros(usage,snapshot);else if(state==='completed'){state='refunded';reviewReason='missing_usage';}}
  catch {state='refunded';usage=null;reviewReason='invalid_usage';}
  if(state==='review')state='refunded';
  if(state==='refunded')cost=0;
  if(state==='refunded'&&!reviewReason)reviewReason=blockRoute?'request_failed':'client_cancelled';
  const settled=await env.DB.prepare("UPDATE metered_requests SET state=?,cost_micros=?,usage_json=?,review_reason=?,review_required=0 WHERE id=? AND state='reserved'").bind(state,cost,usage?JSON.stringify(usage):null,reviewReason,id).run();
  // Late cancellation/duplicate completion must not change route health or costs.
  if(settled.meta?.changes===0)return (await env.DB.prepare('SELECT state FROM metered_requests WHERE id=?').bind(id).first())?.state;
  if(usage && snapshot.costPrice) {
    const estimate=costMicros(usage,{...snapshot,multiplierPpm:1000000,price:{...snapshot.price,...snapshot.costPrice}});
    await env.DB.prepare('UPDATE metered_requests SET upstream_cost_estimate_micros=? WHERE id=? AND upstream_cost_estimate_micros IS NULL').bind(estimate,id).run();
  }
  // Failure reasons remain auditable but never alter account or global route state.
  return state;
}
async function releaseUpstreamLease(env,requestId,profileId=null) {
  const suffix=profileId?' AND profile_id=?':'';
  const statement=env.DB.prepare(`UPDATE upstream_leases SET state='released',released_at=CURRENT_TIMESTAMP WHERE request_id=? AND state='active'${suffix}`);
  await (profileId?statement.bind(requestId,profileId):statement.bind(requestId)).run();
}
async function acquireUpstreamLease(env,requestId,accountId,profileId,apiKeyId=null) {
  const id=crypto.randomUUID();
  try {
    await env.DB.prepare("INSERT INTO upstream_leases(id,request_id,account_id,profile_id,api_key_id,expires_at) VALUES(?,?,?,?,?,datetime('now','+5 minutes'))")
      .bind(id,requestId,accountId,profileId,apiKeyId).run();
    return {ok:true,id};
  } catch(error) {
    const message=String(error);
    if(message.includes('API_KEY_CONCURRENCY_LIMIT'))return {ok:false,reason:'api_key'};
    if(message.includes('ACCOUNT_CONCURRENCY_LIMIT'))return {ok:false,reason:'account'};
    if(message.includes('UPSTREAM_CAPACITY_LIMIT'))return {ok:false,reason:'capacity'};
    throw error;
  }
}
function retryableUpstreamStatus(status) {
  return status===408 || status===429 || status===504 || status>=500;
}
export async function releaseExpiredRequests(env,accountId=null) {
  const expired=env.DB.prepare(`UPDATE metered_requests SET state='refunded',cost_micros=0,review_reason='abandoned',review_required=0 WHERE state='reserved' AND created_at<datetime('now','-5 minutes')${accountId?' AND account_id=?':''}`);
  await env.DB.batch([
    env.DB.prepare("UPDATE upstream_leases SET state='released',released_at=CURRENT_TIMESTAMP WHERE state='active' AND expires_at<=CURRENT_TIMESTAMP"),
    accountId?expired.bind(accountId):expired
  ]);
}
export async function meteredProxy(request,env,ctx,{accountId,channel,body,upstream,candidates,history,billingModel=null,agentRoute=null,taskId=null,nativeWebSearch=false,imageTool=null,webTurnId=null,apiKeyId=null,forceProtocol=null,allowNonStream=false}) {
  const startedAt=Date.now();
  let pool=(Array.isArray(candidates)&&candidates.length?candidates:upstream?[upstream]:[]).filter(candidate=>candidate?.profileId&&candidate.baseUrl&&candidate.apiKey);
  if((channel==='desktop_opencode'||channel==='public_api'||agentRoute) && (!agentRoute || !agentRoute.enabled || agentRoute.model_id!==body.model || !pool.length))return reply({error:'Agent 路由未经验证。'},503);
  // Recover abandoned reservations only after the upstream timeout has elapsed.
  await releaseExpiredRequests(env,accountId);
  if(agentRoute){
    const healthy=[];
    for(const candidate of pool){const health=await env.DB.prepare('SELECT reason FROM agent_route_health WHERE model_id=? AND profile_id=? AND protocol=?').bind(agentRoute.model_id,candidate.profileId,agentRoute.protocol).first();if(!health||['usage_review','abandoned'].includes(health.reason))healthy.push(candidate);}
    pool=healthy;
    if(!pool.length)return requestError('当前上游不可用，请检查模型配置。',503,'ROUTE_UNAVAILABLE');
  }
  const data=await catalog(env);
  const requestedModel=body.model==='gpt-5.6'?data.settings.default_model:body.model;
  if(requestedModel===AUTO_REVIEW_MODEL_ID)return reply({error:'旧版自动审核协议不可用，请更新客户端。'},503);
  const model=data.models.find(m=>m.id===requestedModel);
  if(!model?.enabled || !(channel==='web_chat'&&!agentRoute?model.web_enabled:model.agent_enabled)) return reply({error:'所选模型暂不可用。'},400);
  pool=pool.filter(candidate=>!candidate.routeModelId||candidate.routeModelId===model.upstream_id);
  if(!pool.length)return reply({error:'所选模型没有启用的上游路由。'},503);
  const autoReview=channel==='desktop_codex'&&billingModel&&model.id===AUTO_REVIEW_BILLING_MODEL_ID&&model.id!==billingModel;
  if(billingModel&&model.id!==billingModel&&!autoReview)return reply({error:'执行凭据绑定模型与请求不一致，请重新连接。'},403);
  if(autoReview&&!await autoReviewCapability(env,data))return reply({error:'替我审批暂不可用：生产开关或 Luna 真实用量探测未通过。'},503);
  if(!autoReview && !agentRoute) {
    const verified=[];
    for(const candidate of pool) {
      const proof=await env.DB.prepare("SELECT status FROM upstream_route_probes WHERE profile_id=? AND channel=? AND model_id=? AND protocol=? AND status='ok' AND metering_verified=1").bind(candidate.profileId,channel,candidate.upstreamModelId||model.upstream_id,candidate.protocol||(channel==='web_chat'?'chat':'responses')).first();
      if(proof)verified.push(candidate);
    }
    pool=verified;
    if(!pool.length)return reply({error:'当前渠道的模型尚未验证，请联系管理员。'},503);
  }
  if(body.service_tier && !['auto','default'].includes(body.service_tier)) return reply({error:'当前仅支持 Standard 计费。'},400);
  if(body.background || body.previous_response_id) return reply({error:'请发送完整上下文；暂不支持后台任务或上游会话引用。'},400);
  const effectiveProtocol=forceProtocol||(agentRoute?agentRoute.protocol:(pool[0]?.protocol||(channel==='web_chat'?'chat':'responses')));
  if(body.tools!==undefined&&(!Array.isArray(body.tools)||channel==='web_chat'||body.tools.some(t=>!isAllowedDesktopTool(t,effectiveProtocol)))) return reply({error:'暂不支持该工具类型。'},400);
  if(nativeWebSearch&&(channel!=='web_chat'||body.tools!==undefined||!pool.every(c=>supportsWebChatSearch(c,agentRoute))))return reply({error:'联网路由未通过验证。'},400);
  if(imageTool&&(channel!=='web_chat'||body.tools!==undefined))return reply({error:'生图工具来源无效。'},400);
  if(body.n!==undefined&&body.n!==1) return reply({error:'每次请求只支持一个结果。'},400);
  const desktopSearchTool=channel!=='web_chat'&&hasDesktopSearchTool(body.tools);
  const desktopAutoWebSearch=channel==='desktop_opencode'&&typeof taskId==='string'&&/^(?:agent_|[a-z]{6}_[a-f0-9]{64}$)/.test(taskId)&&effectiveProtocol==='responses'&&Array.isArray(body.tools)&&body.tools.length>0&&!desktopSearchTool&&!body.tools.some(t=>t?.type==='function'&&t?.name==='web_search')&&(body.tool_choice===undefined||body.tool_choice==='auto')&&pool.some(c=>supportsWebSearch(c,agentRoute));
  const price=model.price;
  const upstreamModel=model.upstream_id;
  const nativeProvider=channel==='web_chat'?nativeWebProvider(pool[0],agentRoute):null;
  const snapshot={requestedModel,billingModel:model.id,selectedModel:billingModel||model.id,requestPurpose:autoReview?'auto_review':'task',upstreamModel,profileId:null,attempts:[],price,revision:model.revision,multiplierPpm:model.multiplier_ppm??data.settings.multiplier_ppm,usdCnyPpm:data.settings.usd_cny_ppm,settingsRevision:data.settings.revision,
    ...(nativeWebSearch||desktopSearchTool||desktopAutoWebSearch?{webSearch:{provider:nativeProvider||'native',protocol:nativeProvider||'responses',toolFee:'not_in_token_estimate'}}:{}),
    ...(channel==='web_chat'&&webTurnId?{webTurnId}:{}),
    ...(apiKeyId?{apiKeyId}:{}),
    ...(agentRoute?{agentProtocol:forceProtocol||agentRoute.protocol,routeRevision:agentRoute.revision,taskId,costPrice:agentRoute.cost_price_json?JSON.parse(agentRoute.cost_price_json):null}: {})};
  const requested=body.max_output_tokens??body.max_completion_tokens??body.max_tokens??8192;
  if(!Number.isInteger(requested)||requested<1) return reply({error:'输出上限无效。'},400);
  const native=channel==='desktop_opencode'||channel==='public_api';
  const cachedNative=native?await env.DB.prepare('SELECT model_json FROM official_model_cache WHERE model_id=?').bind(model.id).first():null;
  const nativeModel=cachedNative?JSON.parse(cachedNative.model_json):native?officialModel(model.id):null;
  const outputLimit=native?(nativeModel?.limit?.output||8192):16384;
  if(native&&requested>outputLimit)return reply({error:'输出上限超过当前模型已声明的能力。'},400);
  const maxOutput=Math.min(requested,outputLimit);
  const requestBytes=new TextEncoder().encode(JSON.stringify(body)).length;
  const webImages=channel==='web_chat'&&agentRoute?(body.messages||[]).flatMap(message=>Array.isArray(message.content)?message.content.filter(part=>part.type==='image_url'):[]):[];
  const textBytes=requestBytes-webImages.reduce((total,part)=>total+part.image_url.url.length,0);
  if(textBytes>(native?NATIVE_REQUEST_MAX_BYTES:1000000-4096)) return reply({error:native?'附件与上下文合计超过 16 MiB 请求上限。':'上下文过长，请开始新对话。'},413);
  if(webImages.length&&requestBytes>WEB_CHAT_VISION_PAYLOAD_LIMIT) return reply({error:'附件与上下文合计过大，请减少附件或新建对话。'},413);
  // Compressed PDF/image bytes do not bound visual tokens. Reserve at the
  // declared native context limit for binary input; charge only actual usage.
  const nativeBinaryParts=native?[...(body.messages||[]),...(Array.isArray(body.input)?body.input:[])].flatMap(message=>Array.isArray(message?.content)?message.content.filter(part=>BINARY_PART_TYPES.includes(part?.type)):[]):[];
  const binaryInput=nativeBinaryParts.length>0;
  // Base64 payloads say nothing about token count; estimate them per part.
  const estimateTextBytes=Math.max(0,textBytes-nativeBinaryParts.reduce((total,part)=>total+JSON.stringify(part).length,0));
  const contextLimit=native?(nativeModel?.limit?.context||128000):Number.MAX_SAFE_INTEGER;
  // The web handler has already bounded the dimensions of each visual frame.
  const inputBound=binaryInput?contextLimit:Math.min(textBytes+4096+webImages.length*4096,contextLimit);
  const holdSnapshot={...snapshot,price:{...price,input:Math.max(price.input,price.write)}};
  const worstCase=costMicros({input_tokens:inputBound,output_tokens:maxOutput},holdSnapshot);
  // The worst case (full context for binary input, full output limit) is held
  // whenever the balance allows it. A smaller balance is not locked out: it is
  // admitted on a realistic estimate and holds at most a quarter of what is
  // available, so parallel agent requests still fit. Settlement always charges
  // actual usage up to the balance, independent of the hold.
  const estimateInput=Math.min(Math.ceil(estimateTextBytes/ESTIMATE_BYTES_PER_TOKEN)+4096+(nativeBinaryParts.length+webImages.length)*ESTIMATE_BINARY_PART_TOKENS,contextLimit);
  const estimate=Math.min(worstCase,costMicros({input_tokens:estimateInput,output_tokens:Math.min(maxOutput,ESTIMATE_OUTPUT_TOKENS)},holdSnapshot));
  const funds=await env.DB.prepare('SELECT credit_balance*10000+credit_remainder_micros-billing_reserved_micros AS available,status,billing_blocked FROM accounts WHERE id=?').bind(accountId).first();
  const available=Math.max(0,Number(funds?.available)||0);
  const reserved=Math.min(worstCase,Math.max(estimate,Math.floor(available/4)));
  const retryKey=request.headers.get('idempotency-key');
  if(retryKey&&!/^[a-zA-Z0-9_-]{16,128}$/.test(retryKey))return reply({error:'请求标识无效。'},400);
  const id=retryKey?`${accountId}:${channel}:${retryKey}`:crypto.randomUUID();
  try {await env.DB.prepare('INSERT INTO metered_requests(id,account_id,channel,model,snapshot,reserved_micros) VALUES(?,?,?,?,?,?)').bind(id,accountId,channel,requestedModel,JSON.stringify(snapshot),reserved).run();}
  catch(error){
    const message=String(error);
    if(message.includes('UNIQUE'))return requestError('该请求已受理，请勿重复提交。',409,'REQUEST_EXISTS',false,id);
    if(message.includes('BILLING_INSUFFICIENT')){
      const restricted=funds&&(funds.status!=='active'||funds.billing_blocked);
      return requestError(restricted?'账户受限，请联系客服。':`余额不足：可用余额 ${yuan(available)}，本次请求至少需要 ${yuan(estimate+9999)}。进行中的请求结束后占用会自动释放。`,402,'BILLING_UNAVAILABLE',false,id);
    }
    if(message.includes('AGENT_CONCURRENCY_LIMIT'))return requestError('运行中的请求较多，正在等待空闲。',429,'AGENT_CONCURRENCY_LIMIT',true,id);
    throw error;
  }
  const requestPayload=(candidate,{forceChat=false}={})=>{
    const chat=forceChat||(forceProtocol?forceProtocol==='chat':(agentRoute?agentRoute.protocol:candidate.protocol||(channel==='web_chat'?'chat':'responses'))==='chat');
    const wantsStream=allowNonStream?body.stream===true:true;
    const payload={...body,model:candidate.upstreamModelId||upstreamModel,stream:wantsStream,...(chat?{max_completion_tokens:maxOutput,...(wantsStream?{stream_options:{include_usage:true}}:{})}:{max_output_tokens:maxOutput})};
    delete payload.service_tier;
    delete payload.max_tokens;
    if(chat){delete payload.max_output_tokens;delete payload.input;}
    else {
      delete payload.max_completion_tokens;
      if(channel==='web_chat'){
        payload.input=payload.messages.map(message=>Array.isArray(message.content)?{...message,content:message.content.map(part=>part.type==='image_url'
          ?{type:'input_image',image_url:part.image_url.url,detail:part.image_url.detail}:{type:'input_text',text:part.text})}:message);
        delete payload.messages;
      }
    }
    if(nativeWebSearch&&!chat&&supportsWebSearch(candidate,agentRoute)){payload.tools=[{type:'web_search',search_context_size:'low'}];payload.tool_choice='auto';payload.include=['web_search_call.action.sources'];}
    else if(desktopAutoWebSearch&&supportsWebSearch(candidate,agentRoute)){payload.tools=[...(payload.tools||[]),{type:'web_search',search_context_size:'low'}];}
    if(imageTool){const relaxSchema=/^(?:gemini-|claude-)/i.test(payload.model||'');const fn=relaxSchema?(()=>{const {strict,...rest}=imageTool;return rest;})():imageTool;payload.tools=[...(payload.tools||[]),chat?{type:'function',function:fn}:{type:'function',...fn}];payload.tool_choice='auto';if(!relaxSchema)payload.parallel_tool_calls=false;}
    return {chat,payload};
  };
  const abort=new AbortController();
  const timeout=setTimeout(()=>abort.abort(new DOMException('Upstream timeout','TimeoutError')),Math.max(1,180000-(Date.now()-startedAt)));
  const cancel=()=>abort.abort(request.signal.reason);
  request.signal.addEventListener('abort',cancel,{once:true});
  if(request.signal.aborted)cancel();
  let userCancelled=false,cancelTimer;
  const checkCancellation=async()=>{
    if(history?.cancelled&&await history.cancelled()){
      userCancelled=true;abort.abort(new DOMException('Cancelled','AbortError'));
    }
    abort.signal.throwIfAborted();
  };
  const pollCancellation=async()=>{
    try{await checkCancellation();}catch(error){abort.abort(error);}
    if(!finished&&!abort.signal.aborted)cancelTimer=setTimeout(pollCancellation,1000);
  };
  const timing={prepareMs:Date.now()-startedAt};
  let finished=false;
  function finish(reason){
    if(finished)return;finished=true;clearTimeout(timeout);clearTimeout(cancelTimer);request.signal.removeEventListener('abort',cancel);
    console.log(JSON.stringify({event:'botgo_request',requestId:id,model:requestedModel,...timing,totalMs:Date.now()-startedAt,reason}));
  }
  let response,selected,selectedReader,firstChunk,firstDone=false,uncertain=false,capacityBlocked=0;
  if(history?.cancelled)cancelTimer=setTimeout(pollCancellation,1000);
  try { for(const candidate of [...new Map(pool.map(p=>[p.profileId,p])).values()]) {
    if(abort.signal.aborted)break;
    const lease=await acquireUpstreamLease(env,id,accountId,candidate.profileId,apiKeyId);
    if(!lease.ok) {
      if(lease.reason==='api_key') {await settle(env,id,null,snapshot,'refunded');finish('api_key_capacity');return requestError('该 API Key 并发已达上限（5），请稍后重试。',429,'API_KEY_CONCURRENCY_LIMIT',true,id);}
      if(lease.reason==='account') {await settle(env,id,null,snapshot,'refunded');finish('account_capacity');return requestError('运行中的请求较多，正在等待空闲。',429,'ACCOUNT_CONCURRENCY_LIMIT',true,id);}
      capacityBlocked++;continue;
    }
    snapshot.profileId=candidate.profileId;snapshot.upstreamModel=candidate.upstreamModelId||upstreamModel;snapshot.protocol=forceProtocol||agentRoute?.protocol||candidate.protocol;
    snapshot.attempts.push({profileId:candidate.profileId,startedAt:new Date().toISOString()});
    await env.DB.prepare('UPDATE metered_requests SET snapshot=? WHERE id=? AND state=\'reserved\'').bind(JSON.stringify(snapshot),id).run();
    try {
      await checkCancellation();
      const upstreamStartedAt=Date.now();
      const provider=channel==='web_chat'?nativeWebProvider(candidate,agentRoute):null;
      const nativeResult=provider?await fetchNativeWebUpstream(candidate,{provider,model:candidate.upstreamModelId||upstreamModel,messages:body.messages,maxOutput,nativeWebSearch,imageTool},abort.signal):null;
      if(nativeResult){
        response=nativeResult.response;
        snapshot.protocol=provider;
      }else{
        const {chat,payload}=requestPayload(candidate,{forceChat:Boolean(provider)});
        response=await fetch(`${candidate.baseUrl}/${chat?'chat/completions':'responses'}`,{method:'POST',headers:{authorization:`Bearer ${candidate.apiKey}`,'content-type':'application/json'},body:JSON.stringify(payload),signal:abort.signal,redirect:'manual'});
      }
      timing.upstreamHeadersMs=Date.now()-upstreamStartedAt;
      if(response.ok&&response.body){
        const reader=response.body.getReader();
        try {
          const first=await reader.read();
          abort.signal.throwIfAborted();
          if(first.done&&!first.value?.length)throw new Error('EMPTY_UPSTREAM_RESPONSE');
          timing.firstByteMs=Date.now()-startedAt;
          selected=candidate;selectedReader=reader;firstChunk=first.value;firstDone=first.done;break;
        } catch {
          await reader.cancel().catch(()=>{});await releaseUpstreamLease(env,id,candidate.profileId);uncertain=true;break;
        }
      }
      const retryable=retryableUpstreamStatus(response.status);
      await response.body?.cancel();await releaseUpstreamLease(env,id,candidate.profileId);
      if(!retryable){await settle(env,id,null,snapshot,'refunded',true,'upstream_rejected');finish('upstream_rejected');return requestError('模型请求被上游拒绝，本次未扣费。',response.status>=400&&response.status<500?response.status:502,'UPSTREAM_REJECTED',false,id);}
    } catch {
      // A fetch exception cannot establish whether the upstream accepted the POST.
      await releaseUpstreamLease(env,id,candidate.profileId);uncertain=true;break;
    }
  }}catch(error){
    abort.abort();await releaseUpstreamLease(env,id);finish('gateway_error');
    await settle(env,id,null,snapshot,'refunded',true,'gateway_error');
    return requestError('服务暂不可用，本次未扣费。',503,'GATEWAY_ERROR',false,id);
  }
  if(!selected) {
    const stopped=request.signal.aborted||userCancelled,reason=stopped?'client_cancelled':abort.signal.aborted?'upstream_timeout':uncertain?'request_uncertain':'upstream_unavailable';
    await settle(env,id,null,snapshot,'refunded',!stopped,reason);finish(reason);
    if(stopped)return requestError('请求已停止。',499,'CANCELLED',false,id);
    if(uncertain)return requestError('上游连接中断，执行状态未知，本次未扣费。请手动继续。',502,'REQUEST_UNCERTAIN',false,id);
    if(capacityBlocked===pool.length)return requestError('上游繁忙，正在等待空闲。',429,'UPSTREAM_CAPACITY_LIMIT',true,id);
    return requestError(abort.signal.aborted?'上游响应超时，本次未扣费。':'上游暂不可用，本次未扣费。',502,abort.signal.aborted?'UPSTREAM_TIMEOUT':'UPSTREAM_UNAVAILABLE',true,id);
  }
  const headers={'content-type':response.headers.get('content-type')||'application/json','cache-control':'no-store','x-botgo-request-id':id,'server-timing':`prepare;dur=${timing.prepareMs},upstream_headers;dur=${timing.upstreamHeadersMs},first_byte;dur=${timing.firstByteMs}`};
  if(!headers['content-type'].includes('text/event-stream')) {
    try {
      const reader=selectedReader;let size=firstChunk?.length||0;const chunks=firstChunk?[firstChunk]:[];
      if(size>8*1024*1024){await reader.cancel();throw new Error('RESPONSE_TOO_LARGE');}
      if(!firstDone)for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>8*1024*1024){await reader.cancel();throw new Error('RESPONSE_TOO_LARGE');}chunks.push(value);}
      const bytes=new Uint8Array(size);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}
      const result=JSON.parse(new TextDecoder().decode(bytes));
      abort.signal.throwIfAborted();
      if(result.error||['failed','incomplete'].includes(result.status))throw Error('UPSTREAM_RESPONSE_FAILED');
      if(history?.validateResult&&!history.validateResult(result))throw Error('EMPTY_ANSWER');
      await checkCancellation();
      const search=searchUsage(result);
      const state=await settle(env,id,search?{...result.usage,tool_usage:{web_search:search}}:result.usage,snapshot);
      if(state!=='completed'){if(history)await history.finish(userCancelled?'stopped':'failed');return requestError('回答未完整返回，请稍后重试。',502,'INVALID_RESPONSE',false,id);}
      // Already charged: a persistence failure must not be reported as free.
      if(history)try{await history.result(result);}catch{await history.finish?.('failed').catch(()=>{});return requestError('回答已生成并按实际用量计费，但保存失败，请刷新对话查看。',500,'HISTORY_SAVE_FAILED',false,id);}
      return new Response(bytes,{headers});
    } catch {const stopped=request.signal.aborted||userCancelled;await settle(env,id,null,snapshot,'refunded',!stopped,stopped?'client_cancelled':'invalid_response');if(history)await history.finish(stopped?'stopped':'failed');return requestError(stopped?'请求已停止。':'上游响应异常，本次未扣费。',stopped?499:502,stopped?'CANCELLED':'INVALID_RESPONSE',false,id);}
    finally {finish('json_finished');await releaseUpstreamLease(env,id,selected.profileId);}
  }
  const observer=usageObserver();const transform=new TransformStream();const writer=transform.writable.getWriter();const reader=selectedReader;const outputReader=transform.readable.getReader();let downstreamCancelled=false;
  const stopStream=()=>{void reader.cancel().catch(()=>{});void writer.abort(abort.signal.reason).catch(()=>{});};
  abort.signal.addEventListener('abort',stopStream,{once:true});
  // Cancellation and failure preserve usage for audit, never charge partial work.
  const readable=new ReadableStream({async pull(controller){try{const {done,value}=await outputReader.read();if(done)controller.close();else controller.enqueue(value);}catch(error){controller.error(error);}},async cancel(reason){downstreamCancelled=true;abort.abort();await Promise.allSettled([outputReader.cancel(reason),reader.cancel(reason)]);}});
  const pipeline=(async()=>{
    try {
      if(firstChunk){observer.push(firstChunk);if(history)await history.push(firstChunk);await writer.write(firstChunk);}
      if(!firstDone)for(;;){abort.signal.throwIfAborted();const {done,value}=await reader.read();if(done)break;observer.push(value);if(history)await history.push(value);await writer.write(value);}
      if(downstreamCancelled||request.signal.aborted)throw Error('CANCELLED');
      abort.signal.throwIfAborted();
      await checkCancellation();
      const usage=observer.finish(),failed=observer.failed();
      if(!observer.complete())throw Error('INCOMPLETE_STREAM');
      if(history?.hasAnswer&&!history.hasAnswer())throw Error('EMPTY_ANSWER');
      const state=await settle(env,id,usage,snapshot,failed?'refunded':'completed',true,failed?'stream_failed':null);
      if(history)await history.finish(state==='completed'?'completed':userCancelled?'stopped':'failed');
      if(state!=='completed')await writer.write(new TextEncoder().encode('data: '+JSON.stringify({error:'回答未完整返回，请稍后重试。'})+'\n\n'));
      await writer.close();
    }
    catch(error){const stopped=downstreamCancelled||request.signal.aborted||userCancelled;abort.abort();await reader.cancel().catch(()=>{});try{await settle(env,id,observer.latest(),snapshot,'refunded',!stopped,stopped?'client_cancelled':'stream_failed');if(history)await history.finish(stopped?'stopped':'failed');}finally{await writer.abort(error).catch(()=>{});}}
    finally {abort.signal.removeEventListener('abort',stopStream);const first=observer.firstEventAt();if(first!==null)timing.firstModelEventMs=first-startedAt;finish(downstreamCancelled?'cancelled':'stream_finished');await releaseUpstreamLease(env,id,selected.profileId);}
  })();
  ctx.waitUntil(pipeline);
  return new Response(readable,{headers});
}

export async function handleMeteringAdmin(request,env,path,admin,audit) {
  if(!path.startsWith('/admin/metering'))return null;
  if(request.method==='GET' && path==='/admin/metering/anomalies') {
    const rows=await env.DB.prepare("SELECT id,account_id,channel,model,state,cost_micros,charged_micros,review_reason,created_at,settled_at FROM metered_requests WHERE review_reason IS NOT NULL ORDER BY created_at DESC LIMIT 200").all();
    return reply({anomalies:rows.results||[]});
  }
  if(request.method==='GET' && path==='/admin/metering') {
    const data=await catalog(env);const ledger=await env.DB.prepare('SELECT id,account_id,channel,model,state,cost_micros,charged_micros,upstream_cost_estimate_micros,usage_json,snapshot,review_reason,review_required,created_at,reviewed_at,review_note FROM metered_requests ORDER BY created_at DESC LIMIT 100').all();
    return reply({...data,ledger:ledger.results||[]});
  }
  const body=await request.json().catch(()=>null);
  if(path==='/admin/metering/review')return reply({error:'人工核对已停用，异常请求由系统自动退款。'},410);
  if(path==='/admin/metering/seed' && request.method==='POST') return reply({error:'预置模型回填已停用，请自行添加模型。'},410);
  if(path==='/admin/metering/models'&&request.method==='POST'){
    const id=String(body?.id||'').trim(),name=String(body?.name||'').trim(),upstreamId=String(body?.upstreamId||'').trim();
    const p=body?.price;let source;try{source=new URL(p?.source||'');}catch{}
    if(!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)||id===AUTO_REVIEW_MODEL_ID||!name||name.length>128||!/^[A-Za-z0-9._:/-]{1,128}$/.test(upstreamId)||!p||!['input','cached','write','output','longThreshold','longInput','longOutput'].every(k=>Number.isFinite(p[k])&&p[k]>=0&&p[k]<=10000000)||p.longThreshold<1||p.longInput<1||p.longOutput<1||p.tier!=='default'||source?.protocol!=='https:'||source.username||source.password||!/^\d{4}-\d{2}-\d{2}$/.test(p.date||''))return reply({error:'模型 ID、名称或价格快照无效。'},400);
    try{await env.DB.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json) VALUES(?,?,?,?)').bind(id,name,upstreamId,JSON.stringify(p)).run();}
    catch(error){if(String(error).includes('UNIQUE'))return reply({error:'模型 ID 已存在。'},409);throw error;}
    await audit(env,admin.id,'model_draft_created',{model:id});return reply({ok:true,id},201);
  }
  if(path==='/admin/metering/settings' && request.method==='PUT') {
    const fxAuto=body?.fxAuto===true;
    if(!Number.isSafeInteger(body?.multiplierPpm)||body.multiplierPpm<=0||body.multiplierPpm>100000000||(!fxAuto&&(!Number.isSafeInteger(body?.usdCnyPpm)||body.usdCnyPpm<=0||body.usdCnyPpm>100000000)))return reply({error:'倍率或汇率无效。'},400);
    if(fxAuto)await env.DB.prepare('UPDATE metering_settings SET multiplier_ppm=?,fx_auto=1,revision=revision+1 WHERE id=1').bind(body.multiplierPpm).run();
    else await env.DB.prepare("UPDATE metering_settings SET multiplier_ppm=?,usd_cny_ppm=?,fx_auto=0,fx_updated_at=CURRENT_TIMESTAMP,fx_source='manual',revision=revision+1 WHERE id=1").bind(body.multiplierPpm,body.usdCnyPpm).run();
    await audit(env,admin.id,'metering_settings_changed',{multiplierPpm:body.multiplierPpm,fxAuto,...(!fxAuto?{usdCnyPpm:body.usdCnyPpm}:{})});return reply({ok:true});
  }
  const match=path.match(/^\/admin\/metering\/models\/([a-z0-9._-]+)$/);
  if(match?.[1]===AUTO_REVIEW_MODEL_ID)return reply({error:'codex-auto-review 是保留的原生内部路由，不属于模型目录或价格配置。'},400);
  if(match&&request.method==='DELETE') {
    if(await env.DB.prepare('SELECT model_id FROM agent_model_routes WHERE model_id=?').bind(match[1]).first())return reply({error:'该模型仍有 OpenCode 路由配置，请先禁用模型并保留历史。'},409);
    const model=await env.DB.prepare('SELECT id,upstream_id FROM model_catalog WHERE id=? AND archived=0').bind(match[1]).first();
    if(!model)return reply({error:'模型不存在。'},404);
    const used=await env.DB.prepare('SELECT id FROM metering_settings WHERE default_model=? UNION ALL SELECT channel FROM upstream_routes WHERE model_id=?').bind(model.id,model.upstream_id).first();
    if(used)return reply({error:'请先更换默认模型或路由中的模型。'},409);
    const historical=await env.DB.prepare('SELECT id FROM metered_requests WHERE model=? LIMIT 1').bind(model.id).first();
    if(historical)await env.DB.prepare('UPDATE model_catalog SET archived=1,enabled=0,web_enabled=0,agent_enabled=0 WHERE id=?').bind(model.id).run();
    else await env.DB.prepare('DELETE FROM model_catalog WHERE id=?').bind(model.id).run();
    await audit(env,admin.id,'model_removed',{model:model.id,archived:!!historical});
    return reply({ok:true,archived:!!historical});
  }
  if(match&&request.method==='PUT') {
    const p=body?.price;
    let source;
    try{source=new URL(p?.source||'');}catch{}
    const validSource=source?.protocol==='https:'&&!source.username&&!source.password&&source.hostname.length<=253;
    if(!p||!['input','cached','write','output','longThreshold','longInput','longOutput'].every(k=>Number.isFinite(p[k])&&p[k]>=0&&p[k]<=10000000)||p.longThreshold<1||p.longInput<1||p.longOutput<1||p.tier!=='default'||!validSource||!/^\d{4}-\d{2}-\d{2}$/.test(p.date||''))return reply({error:'价格快照无效。'},400);
    if(body.multiplierPpm!==null&&(!Number.isSafeInteger(body.multiplierPpm)||body.multiplierPpm<=0||body.multiplierPpm>100000000))return reply({error:'模型倍率无效。'},400);
    const upstreamId=String(body.upstreamId||match[1]);
    if(!/^[a-zA-Z0-9._:/-]{1,128}$/.test(upstreamId))return reply({error:'上游模型标识无效。'},400);
    // Only successfully probed profile/channel/model combinations may be enabled.
    const existing=await env.DB.prepare('SELECT web_enabled,agent_enabled FROM model_catalog WHERE id=? AND archived=0').bind(match[1]).first();
    if(!existing)return reply({error:'模型不存在。'},404);
    const channels={web:body.web===undefined?!!existing.web_enabled:body.web,agent:body.agent===undefined?!!existing.agent_enabled:body.agent};
    for(const [flag,channel] of [['web','web_chat'],['agent','desktop_codex']]) if(body.enabled&&body[flag]!==undefined&&channels[flag]) {
      const probe=await env.DB.prepare("SELECT p.status FROM upstream_route_probes p JOIN upstream_route_members r ON r.profile_id=p.profile_id AND r.channel=p.channel AND p.model_id=COALESCE(r.upstream_model_id,r.model_id) AND p.protocol=r.protocol WHERE p.channel=? AND r.model_id=? AND r.enabled=1 AND p.status='ok' AND p.metering_verified=1 ORDER BY p.tested_at DESC LIMIT 1").bind(channel,upstreamId).first();
      const nativeProbe=!probe && flag==='agent'?await env.DB.prepare('SELECT model_id FROM agent_model_routes WHERE model_id=? AND verified_at IS NOT NULL').bind(match[1]).first():null;
      if(!probe&&!nativeProbe)return reply({error:`请先验证 ${channel} 的对应模型能力。`},409);
    }
    await env.DB.prepare('UPDATE model_catalog SET upstream_id=?,enabled=?,web_enabled=?,agent_enabled=?,multiplier_ppm=?,price_json=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(upstreamId,body.enabled?1:0,channels.web?1:0,channels.agent?1:0,body.multiplierPpm,JSON.stringify(p),match[1]).run();
    await audit(env,admin.id,'model_pricing_changed',{model:match[1],enabled:!!body.enabled,upstreamId,price:p,multiplierPpm:body.multiplierPpm});return reply({ok:true});
  }
  return reply({error:'计费接口不存在。'},404);
}
