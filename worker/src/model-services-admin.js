import { probeAgentRoute } from './opencode-gateway.js';
import { resolveProfileConfig } from './platform-admin.js';
import { officialCatalogModel,officialImageModel,officialModel,officialModelIds } from './official-pricing.js';
import { verifiedOfficialModel, supportsOfficialSync, syncActiveOfficialPrices } from './official-price-sync.js';
import { imageCostMicros } from './metering.js';

const reply=(data,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
const modelIdPattern=/^[a-z0-9][a-z0-9._-]{0,127}$/;
const upstreamModelPattern=/^[A-Za-z0-9._:/-]{1,128}$/;
const priceKeys=['input','cached','write','output','longThreshold','longInput','longOutput'];

function validConfig(value,id,cachedOfficial=null){
  if(!value||!modelIdPattern.test(id)||id==='codex-auto-review'||typeof value.name!=='string'||!value.name.trim()||value.name.length>128||!upstreamModelPattern.test(value.upstreamId||''))return false;
  const locked=(cachedOfficial||officialModel(id))?.price;
  if(!locked||!value.price||!priceKeys.every(key=>value.price[key]===locked[key])||value.price.source!==locked.source||value.price.date!==locked.date||value.price.tier!==locked.tier)return false;
  const price=value.price;let source;try{source=new URL(price?.source||'');}catch{return false;}
  if(price?.tier!=='default'||priceKeys.some(key=>!Number.isFinite(price[key])||price[key]<0||price[key]>10000000)||price.longThreshold<1||price.longInput<1||price.longOutput<1||source.protocol!=='https:'||source.username||source.password||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(price.date||''))return false;
  if(!Array.isArray(value.members)||value.members.length>50||new Set(value.members.map(item=>item.profileId)).size!==value.members.length)return false;
  return value.members.every(item=>/^[0-9a-f-]{36}$/i.test(item.profileId||'')&&upstreamModelPattern.test(item.upstreamModelId||'')&&['chat','responses'].includes(item.protocol)&&Number.isInteger(item.priority)&&item.priority>=0&&item.priority<=10000);
}

async function fingerprint(row,member){
  const text=[row.base_url,row.api_key_ciphertext,row.api_key_iv,member.upstreamModelId,member.protocol].join('\n');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),byte=>byte.toString(16).padStart(2,'0')).join('');
}

function probeFailure(error){
  const raw=String(error?.message||'');
  const http=/^HTTP_(\d{3})$/.exec(raw);
  if(http)return {code:'UPSTREAM_HTTP',stage:'upstream_http',upstreamStatus:Number(http[1]),...(error.upstreamCode?{upstreamCode:error.upstreamCode}:{})};
  if(raw==='MISSING_USAGE'||raw==='INVALID_USAGE')return {code:raw,stage:'usage'};
  if(raw==='MISSING_TOOL')return {code:raw,stage:'tools'};
  if(raw==='EXPECTED_SSE'||raw==='PROBE_SIZE')return {code:raw,stage:'stream'};
  if(error?.name==='TimeoutError'||error?.name==='AbortError')return {code:'UPSTREAM_TIMEOUT',stage:'connection'};
  if(error instanceof SyntaxError)return {code:'INVALID_UPSTREAM_JSON',stage:'stream_or_tools'};
  return {code:'PROBE_FAILED',stage:'unknown'};
}

async function readImageProbe(response){
  const reader=response.body?.getReader();if(!reader)throw Error('EMPTY_RESPONSE');
  const chunks=[];let size=0;
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>4*1024*1024){await reader.cancel();throw Error('RESPONSE_TOO_LARGE');}chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function handleModelServicesAdmin(request,env,path,admin,audit){
  if(!path.startsWith('/admin/model-services'))return null;
  if(path==='/admin/model-services/prices'&&request.method==='GET'){
    const references=new Map(officialModelIds.map(id=>[id,{id,reference:officialCatalogModel(id),verification:{status:'pinned',checkedAt:null}}]));
    const cached=(await env.DB.prepare('SELECT model_id,model_json,fetched_at FROM official_model_cache ORDER BY fetched_at DESC LIMIT 100').all()).results||[];
    for(const row of cached)references.set(row.model_id,{id:row.model_id,reference:JSON.parse(row.model_json),verification:{status:'cached',checkedAt:row.fetched_at}});
    return reply({models:[...references.values()].map(item=>({...item,official:item.reference?.agent?item.reference:null}))});
  }
  if(path==='/admin/model-services/refresh-prices'&&request.method==='POST'){
    const input=await request.json().catch(()=>null);
    if(!Array.isArray(input?.modelIds)||!input.modelIds.length||input.modelIds.length>5||
        input.modelIds.some(id=>typeof id!=='string'||!modelIdPattern.test(id)))return reply({error:'每次最多核对 5 个有效模型。'},400);
    const models=[],docCache=new Map();
    for(const id of [...new Set(input.modelIds)]){
      const verification={};
      const reference=await verifiedOfficialModel(env,id,{force:true,verification,docCache});
      models.push({id,official:reference?.agent?reference:null,reference,verification});
    }
    await audit(env,admin.id,'official_prices_refreshed',{models:models.map(item=>({id:item.id,status:item.verification.status}))});
    return reply({models});
  }
  if(path==='/admin/model-services/sync-active'&&request.method==='POST'){
    const result=await syncActiveOfficialPrices(env);
    await audit(env,admin.id,'official_prices_synced_active',{checked:result.checked,updated:result.updated,models:result.models});
    return reply({ok:true,...result});
  }
  if(path==='/admin/model-services/images'&&request.method==='GET'){
    const rows=(await env.DB.prepare(`SELECT r.*,p.name AS upstream_name,p.base_url FROM image_model_routes r
      JOIN upstream_profiles p ON p.id=r.profile_id ORDER BY r.updated_at DESC`).all()).results||[];
    const settings=await env.DB.prepare('SELECT default_image_model FROM metering_settings WHERE id=1').first();
    return reply({defaultModelId:settings?.default_image_model||null,images:rows.map(row=>({...row,price:JSON.parse(row.price_json),enabled:!!row.enabled}))});
  }
  if(path==='/admin/model-services/images/default'&&request.method==='PUT'){
    const input=await request.json().catch(()=>null),modelId=input?.modelId;
    if(typeof modelId!=='string'||!modelIdPattern.test(modelId))return reply({error:'请选择有效的生图模型。'},400);
    const route=await env.DB.prepare(`SELECT r.model_id FROM image_model_routes r JOIN upstream_profiles p ON p.id=r.profile_id
      WHERE r.model_id=? AND r.enabled=1 AND r.verified_at IS NOT NULL AND p.retired_at IS NULL`).bind(modelId).first();
    if(!route)return reply({error:'只能将已启用且已验证的生图模型设为默认。'},409);
    await env.DB.prepare('UPDATE metering_settings SET default_image_model=?,revision=revision+1 WHERE id=1').bind(modelId).run();
    await audit(env,admin.id,'default_image_model_changed',{model:modelId});return reply({ok:true,defaultModelId:modelId});
  }
  const imageMultiplierMatch=path.match(/^\/admin\/model-services\/images\/([a-z0-9._-]{1,128})\/multiplier$/);
  if(imageMultiplierMatch&&request.method==='PUT'){
    const input=await request.json().catch(()=>null),ppm=input?.multiplierPpm;
    if(ppm!==null&&(!Number.isSafeInteger(ppm)||ppm<=0||ppm>100000000))return reply({error:'生图模型倍率无效。'},400);
    const changed=await env.DB.prepare('UPDATE image_model_routes SET multiplier_ppm=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE model_id=?').bind(ppm,imageMultiplierMatch[1]).run();
    if(!changed.meta?.changes)return reply({error:'生图模型不存在。'},404);
    await audit(env,admin.id,'image_model_multiplier_changed',{model:imageMultiplierMatch[1],multiplierPpm:ppm});
    return reply({ok:true});
  }
  const imageRemove=path.match(/^\/admin\/model-services\/images\/([a-z0-9._-]{1,128})$/);
  if(imageRemove&&request.method==='DELETE'){
    const settings=await env.DB.prepare('SELECT default_image_model FROM metering_settings WHERE id=1').first();
    if(settings?.default_image_model===imageRemove[1])return reply({error:'请先设置其他默认生图模型，再删除当前默认型号。'},409);
    const result=await env.DB.prepare('DELETE FROM image_model_routes WHERE model_id=?').bind(imageRemove[1]).run();
    if(!result.meta?.changes)return reply({error:'生图模型不存在。'},404);
    await audit(env,admin.id,'image_model_removed',{model:imageRemove[1]});return reply({ok:true});
  }
  if(path==='/admin/model-services/image-import'&&request.method==='POST'){
    const input=await request.json().catch(()=>null),profileId=String(input?.profileId||''),upstreamModelId=String(input?.modelId||'');
    const billingModelId=String(input?.billingModelId||upstreamModelId).toLowerCase();
    if(!/^[0-9a-f-]{36}$/i.test(profileId)||!upstreamModelPattern.test(upstreamModelId)||!modelIdPattern.test(upstreamModelId.toLowerCase())||!modelIdPattern.test(billingModelId))return reply({error:'请选择有效上游和官方生图计价型号。'},400);
    const billing=await verifiedOfficialModel(env,billingModelId,{force:true});
    if(!billing?.imagePrice)return reply({error:'官方生图计价型号尚未核价。'},400);
    const profile=await resolveProfileConfig(env,profileId);if(!profile)return reply({error:'上游不存在或已退役。'},404);
    const exact=upstreamModelId.toLowerCase()===billingModelId?billing:await verifiedOfficialModel(env,upstreamModelId.toLowerCase());
    if(exact&&billingModelId!==exact.id)return reply({error:'官方生图型号必须使用自身的官方价格。'},400);
    let response;
    try{response=await fetch(`${profile.baseUrl}/images/generations`,{method:'POST',redirect:'manual',headers:{authorization:`Bearer ${profile.apiKey}`,'content-type':'application/json'},signal:AbortSignal.timeout(90000),body:JSON.stringify({model:upstreamModelId,prompt:'A simple blue square on a white background.',size:'1024x1024',quality:'low',n:1,output_format:'png'})});}
    catch(error){return reply({ok:false,code:error?.name==='TimeoutError'?'UPSTREAM_TIMEOUT':'UPSTREAM_CONNECT',stage:'image_generation'});}
    if(!response.ok){await response.body?.cancel();return reply({ok:false,code:'UPSTREAM_HTTP',stage:'image_generation',upstreamStatus:response.status});}
    let result;try{result=await readImageProbe(response);}catch{await response.body?.cancel().catch(()=>{});return reply({ok:false,code:'INVALID_IMAGE_RESPONSE',stage:'response'});}
    const usage=result.usage,price=billing.imagePrice;
    try{imageCostMicros(usage,{price,multiplierPpm:1000000,usdCnyPpm:1000000});}catch{return reply({ok:false,code:'MISSING_IMAGE_USAGE',stage:'usage'});}
    if(!Array.isArray(result.data)||!result.data[0]?.b64_json)return reply({ok:false,code:'MISSING_IMAGE_DATA',stage:'response'});
    const modelId=upstreamModelId.toLowerCase(),name=String(input?.name||modelId).slice(0,128),setDefault=input?.setDefault===true;
    await env.DB.prepare(`INSERT INTO image_model_routes(model_id,name,profile_id,upstream_model_id,billing_model_id,price_json,enabled,verified_at)
      VALUES(?,?,?,?,?,?,1,CURRENT_TIMESTAMP) ON CONFLICT(model_id) DO UPDATE SET name=excluded.name,profile_id=excluded.profile_id,
      upstream_model_id=excluded.upstream_model_id,billing_model_id=excluded.billing_model_id,price_json=excluded.price_json,
      enabled=1,verified_at=CURRENT_TIMESTAMP,revision=image_model_routes.revision+1,updated_at=CURRENT_TIMESTAMP`).bind(modelId,name,profileId,upstreamModelId,billingModelId,JSON.stringify(price)).run();
    if(setDefault)await env.DB.prepare('UPDATE metering_settings SET default_image_model=?,revision=revision+1 WHERE id=1').bind(modelId).run();
    else await env.DB.prepare('UPDATE metering_settings SET default_image_model=?,revision=revision+1 WHERE id=1 AND default_image_model IS NULL').bind(modelId).run();
    await audit(env,admin.id,'image_model_imported',{model:modelId,upstreamModelId,billingModelId,profileId,setDefault});
    return reply({ok:true,model:modelId,billingModelId,setDefault});
  }
  if(path==='/admin/model-services/available'&&request.method==='GET'){
    const profileId=new URL(request.url).searchParams.get('profileId');
    if(!/^[0-9a-f-]{36}$/i.test(profileId||''))return reply({error:'请选择上游。'},400);
    const profile=await resolveProfileConfig(env,profileId);if(!profile)return reply({error:'上游不存在或已退役。'},404);
    let response;try{response=await fetch(`${profile.baseUrl}/models`,{headers:{authorization:`Bearer ${profile.apiKey}`},redirect:'manual',signal:AbortSignal.timeout(15000)});}catch{return reply({error:'读取上游模型列表失败。'},502);}
    if(!response.ok){await response.body?.cancel();return reply({error:`上游模型列表返回 HTTP ${response.status}。`,upstreamStatus:response.status},502);}
    const reader=response.body?.getReader();if(!reader)return reply({error:'上游模型列表为空。'},502);
    const chunks=[];let size=0;try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>1024*1024){await reader.cancel();return reply({error:'上游模型列表过大。'},502);}chunks.push(value);}}catch{return reply({error:'读取上游模型列表失败。'},502);}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    let data;try{data=JSON.parse(new TextDecoder().decode(bytes));}catch{return reply({error:'上游模型列表格式无效。'},502);}
    const ids=[...new Set((Array.isArray(data?.data)?data.data:[]).map(item=>item?.id).filter(id=>typeof id==='string'&&id.length<=128))]
      .filter(id=>/^(gpt-|claude-|grok-|gemini-)/i.test(id));
    const params=new URL(request.url).searchParams;
    const cachedOnly=params.get('prices')==='cached';
    const refresh=!cachedOnly&&params.get('refresh')==='1';
    const stored=(await env.DB.prepare('SELECT model_id,model_json,fetched_at FROM official_model_cache ORDER BY fetched_at DESC LIMIT 100').all()).results||[];
    const cached=new Map(stored.map(row=>[row.model_id,JSON.parse(row.model_json)]));
    const uncached=cachedOnly?[]:ids.filter(id=>!officialCatalogModel(id)&&!cached.has(id)&&supportsOfficialSync(id)).slice(0,5);
    const refreshIds=refresh?ids.filter(supportsOfficialSync).slice(0,5):[];
    // The UI refreshes in batches of five: stay within Workers Free request limits.
    const references=new Map(await Promise.all(ids.map(async id=>[id,
      uncached.includes(id)||refreshIds.includes(id)
        ?await verifiedOfficialModel(env,id,{force:refresh}) :cached.get(id)||officialCatalogModel(id)])));
    const imageChoices=new Map(officialModelIds.map(modelId=>officialImageModel(modelId)).filter(Boolean).map(model=>[model.id,model]));
    for(const row of stored){const model=JSON.parse(row.model_json);if(model.imagePrice)imageChoices.set(model.id,model);}
    return reply({models:ids.map(id=>{
      const reference=references.get(id);
      return {id,official:reference?.agent?reference:null,reference,imageEligible:Boolean(reference&&!reference.agent||/^gpt-image-/i.test(id)),
        billingModels:[...imageChoices.values()].map(model=>({id:model.id,name:model.name})),
        reason:reference&&!reference.agent?'image_generation':!reference?'unverified_alias':null,
        verification:{status:cached.has(id)?'cached':reference?'pinned':'unverified',checkedAt:stored.find(row=>row.model_id===id)?.fetched_at||null}};
    }),supported:officialModelIds});
  }
  if(path==='/admin/model-services/import'&&request.method==='POST'){
    const input=await request.json().catch(()=>null),profileId=String(input?.profileId||''),id=String(input?.modelId||''),requestedProtocol=input?.protocol??'auto';
    const official=await verifiedOfficialModel(env,id,{force:true});
    if(!/^[0-9a-f-]{36}$/i.test(profileId)||!official?.agent||!official.price||!['auto','chat','responses'].includes(requestedProtocol))return reply({error:'仅支持已核实官方价格的对话模型及有效上游。'},400);
    const profile=await env.DB.prepare('SELECT id,retired_at FROM upstream_profiles WHERE id=?').bind(profileId).first();if(!profile||profile.retired_at)return reply({error:'上游不存在或已退役。'},404);
    const current=await env.DB.prepare('SELECT id,name,archived FROM model_catalog WHERE id=?').bind(id).first();
    const route=await env.DB.prepare('SELECT protocol FROM agent_model_routes WHERE model_id=?').bind(id).first();
    if(route&&requestedProtocol!=='auto'&&route.protocol!==requestedProtocol)return reply({error:'现有模型使用另一协议，请选择相同协议。'},409);
    const preferredOrder=/^(?:claude-|gemini-)/i.test(id)?['chat','responses']:['responses','chat'];
    const protocolsToTry=route?[route.protocol]:requestedProtocol==='auto'?preferredOrder:[requestedProtocol];
    let protocol=null,lastError=null;
    for(const candidateProtocol of protocolsToTry){
      try{await probeAgentRoute(env,{profile_id:profileId,protocol:candidateProtocol},id);protocol=candidateProtocol;break;}
      catch(error){lastError=error;}
    }
    if(!protocol)return reply({ok:false,...probeFailure(lastError)});
    const member=await env.DB.prepare('SELECT profile_id FROM agent_route_members WHERE model_id=? AND profile_id=?').bind(id,profileId).first();
    const statements=[];
    if(!current)statements.push(env.DB.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json,enabled,web_enabled,agent_enabled,multiplier_ppm) VALUES(?,?,?,?,1,0,1,NULL)').bind(id,official.name,id,JSON.stringify(official.price)));
    else statements.push(env.DB.prepare('UPDATE model_catalog SET name=?,upstream_id=?,price_json=?,enabled=1,web_enabled=0,agent_enabled=1,archived=0,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(official.name,id,JSON.stringify(official.price),id));
    if(!route)statements.push(env.DB.prepare('INSERT INTO agent_model_routes(model_id,profile_id,protocol,enabled,verified_at) VALUES(?,?,?,1,CURRENT_TIMESTAMP)').bind(id,profileId,protocol));
    else statements.push(env.DB.prepare('UPDATE agent_model_routes SET enabled=1,verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE model_id=?').bind(id));
    if(member)statements.push(env.DB.prepare('UPDATE agent_route_members SET upstream_model_id=?,enabled=1,verified_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE model_id=? AND profile_id=?').bind(id,id,profileId));
    else statements.push(env.DB.prepare('INSERT INTO agent_route_members(model_id,profile_id,upstream_model_id,enabled,priority,verified_at) VALUES(?,?,?,?,(SELECT COALESCE(MAX(priority),0)+10 FROM agent_route_members WHERE model_id=?),CURRENT_TIMESTAMP)').bind(id,profileId,id,1,id));
    statements.push(env.DB.prepare('DELETE FROM model_service_drafts WHERE model_id=?').bind(id));
    await env.DB.batch(statements);
    await audit(env,admin.id,'official_model_imported',{model:id,profileId,protocol});return reply({ok:true,model:id,protocol,backup:!!route});
  }
  const removeMatch=path.match(/^\/admin\/model-services\/([a-z0-9._-]+)$/);
  if(removeMatch&&request.method==='DELETE'){
    const id=removeMatch[1];
    const current=await env.DB.prepare('SELECT id FROM model_catalog WHERE id=? AND archived=0').bind(id).first();
    if(!current)return reply({error:'模型不存在。'},404);
    const fallback=await env.DB.prepare('SELECT id FROM model_catalog WHERE id<>? AND archived=0 AND enabled=1 AND agent_enabled=1 ORDER BY updated_at DESC LIMIT 1').bind(id).first();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM agent_route_health WHERE model_id=?').bind(id),
      env.DB.prepare('DELETE FROM agent_route_members WHERE model_id=?').bind(id),
      env.DB.prepare('DELETE FROM agent_model_routes WHERE model_id=?').bind(id),
      env.DB.prepare('DELETE FROM model_service_drafts WHERE model_id=?').bind(id),
      env.DB.prepare('UPDATE model_catalog SET archived=1,enabled=0,web_enabled=0,agent_enabled=0,multiplier_ppm=NULL,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(id),
      env.DB.prepare('UPDATE metering_settings SET default_model=?,revision=revision+1 WHERE id=1 AND default_model=?').bind(fallback?.id||'',id)
    ]);
    await audit(env,admin.id,'model_removed',{model:id,replacementDefault:fallback?.id||null});
    return reply({ok:true,archived:true,replacementDefault:fallback?.id||null});
  }
  if(path==='/admin/model-services/probe-binding'&&request.method==='POST'){
    const input=await request.json().catch(()=>null),id=String(input?.modelId||''),profileId=String(input?.profileId||'');
    if(!modelIdPattern.test(id)||!/^[0-9a-f-]{36}$/i.test(profileId))return reply({error:'模型或上游无效。'},400);
    const route=await env.DB.prepare('SELECT r.protocol,m.upstream_model_id FROM agent_model_routes r JOIN agent_route_members m ON m.model_id=r.model_id WHERE r.model_id=? AND m.profile_id=? AND m.enabled=1').bind(id,profileId).first();
    if(!route)return reply({error:'模型绑定不存在。'},404);
    try{await probeAgentRoute(env,{profile_id:profileId,protocol:route.protocol},route.upstream_model_id||id);return reply({ok:true});}
    catch(error){return reply({ok:false,...probeFailure(error)});}
  }
  const multiplierMatch=path.match(/^\/admin\/model-services\/([a-z0-9._-]+)\/multiplier$/);
  if(multiplierMatch&&request.method==='PUT'){
    const input=await request.json().catch(()=>null),ppm=input?.multiplierPpm;
    if(ppm!==null&&(!Number.isSafeInteger(ppm)||ppm<=0||ppm>100000000))return reply({error:'模型倍率无效。'},400);
    const changed=await env.DB.prepare('UPDATE model_catalog SET multiplier_ppm=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND archived=0').bind(ppm,multiplierMatch[1]).run();
    if(!changed.meta?.changes)return reply({error:'模型不存在。'},404);
    await audit(env,admin.id,'model_multiplier_changed',{model:multiplierMatch[1],multiplierPpm:ppm});return reply({ok:true});
  }
  if(path==='/admin/model-services'&&request.method==='GET'){
    const rows=(await env.DB.prepare('SELECT model_id,config_json,tested_json,updated_at FROM model_service_drafts ORDER BY updated_at DESC').all()).results||[];
    return reply({drafts:rows.map(row=>({modelId:row.model_id,config:JSON.parse(row.config_json),tested:JSON.parse(row.tested_json),updatedAt:row.updated_at}))});
  }
  const match=path.match(/^\/admin\/model-services\/([a-z0-9._-]+)(?:\/(test|publish))?$/);
  if(!match)return reply({error:'接口不存在。'},404);
  const id=match[1],operation=match[2];
  if(!operation&&request.method==='PUT'){
    const config=await request.json().catch(()=>null);
    const cachedRow=await env.DB.prepare('SELECT model_json FROM official_model_cache WHERE model_id=?').bind(id).first();
    const cachedOfficial=cachedRow?JSON.parse(cachedRow.model_json):null;
    if(!validConfig(config,id,cachedOfficial))return reply({error:'模型、价格或上游绑定无效。'},400);
    for(const member of config.members){const profile=await env.DB.prepare('SELECT id FROM upstream_profiles WHERE id=? AND retired_at IS NULL').bind(member.profileId).first();if(!profile)return reply({error:`上游 ${member.profileId} 不存在或已退役。`},409);}
    await env.DB.prepare("INSERT INTO model_service_drafts(model_id,config_json,tested_json) VALUES(?,?,'{}') ON CONFLICT(model_id) DO UPDATE SET config_json=excluded.config_json,tested_json='{}',updated_at=CURRENT_TIMESTAMP").bind(id,JSON.stringify(config)).run();
    await audit(env,admin.id,'model_service_draft_saved',{model:id});return reply({ok:true});
  }
  const row=await env.DB.prepare('SELECT config_json,tested_json FROM model_service_drafts WHERE model_id=?').bind(id).first();
  if(!row)return reply({error:'请先保存模型草稿。'},404);
  const config=JSON.parse(row.config_json),tested=JSON.parse(row.tested_json);
  if(operation==='test'&&request.method==='POST'){
    const results=[];
    for(const member of config.members){
      const profile=await env.DB.prepare('SELECT id,base_url,api_key_ciphertext,api_key_iv,retired_at FROM upstream_profiles WHERE id=?').bind(member.profileId).first();
      if(!profile||profile.retired_at){results.push({profileId:member.profileId,ok:false,code:'PROFILE_RETIRED'});delete tested[member.profileId];continue;}
      try{await probeAgentRoute(env,{profile_id:member.profileId,protocol:member.protocol},member.upstreamModelId);tested[member.profileId]=await fingerprint(profile,member);results.push({profileId:member.profileId,ok:true,stages:{stream:true,usage:true,tools:true,continuation:true}});}
      catch(error){delete tested[member.profileId];results.push({profileId:member.profileId,ok:false,...probeFailure(error)});}
    }
    await env.DB.prepare('UPDATE model_service_drafts SET tested_json=? WHERE model_id=? AND config_json=?').bind(JSON.stringify(tested),id,row.config_json).run();
    await audit(env,admin.id,'model_service_draft_tested',{model:id,results:results.map(({profileId,ok,code})=>({profileId,ok,code}))});
    return reply({ok:results.length>0&&results.every(result=>result.ok),results});
  }
  if(operation==='publish'&&request.method==='POST'){
    const cachedRow=await env.DB.prepare('SELECT model_json FROM official_model_cache WHERE model_id=?').bind(id).first();
    const cachedOfficial=cachedRow?JSON.parse(cachedRow.model_json):null;
    if(!validConfig(config,id,cachedOfficial))return reply({error:'草稿价格已失效，请从上游重新添加官方模型。'},409);
    if(!config.members.length)return reply({error:'请先绑定至少一个上游。'},409);
    const protocols=new Set(config.members.map(member=>member.protocol));
    if(protocols.size!==1)return reply({error:'同一模型的上游必须使用相同协议。'},409);
    for(const member of config.members){
      const profile=await env.DB.prepare('SELECT id,base_url,api_key_ciphertext,api_key_iv,retired_at FROM upstream_profiles WHERE id=?').bind(member.profileId).first();
      if(!profile||profile.retired_at||tested[member.profileId]!==await fingerprint(profile,member))return reply({error:`上游 ${member.profileId} 的测试已过期，请重新测试。`},409);
    }
    const current=await env.DB.prepare('SELECT id FROM model_catalog WHERE id=? AND archived=0').bind(id).first();
    const primary=config.members[0],statements=[];
    if(!current)statements.push(env.DB.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json,enabled,web_enabled,agent_enabled) VALUES(?,?,?,?,1,0,1)').bind(id,config.name,config.upstreamId,JSON.stringify(config.price)));
    else statements.push(env.DB.prepare('UPDATE model_catalog SET name=?,upstream_id=?,price_json=?,enabled=1,web_enabled=0,agent_enabled=1,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(config.name,config.upstreamId,JSON.stringify(config.price),id));
    statements.push(env.DB.prepare('DELETE FROM agent_route_members WHERE model_id=?').bind(id));
    statements.push(env.DB.prepare(`INSERT INTO agent_model_routes(model_id,profile_id,protocol,enabled,verified_at) VALUES(?,?,?,1,CURRENT_TIMESTAMP) ON CONFLICT(model_id) DO UPDATE SET profile_id=excluded.profile_id,protocol=excluded.protocol,enabled=1,verified_at=CURRENT_TIMESTAMP,revision=revision+1,updated_at=CURRENT_TIMESTAMP`).bind(id,primary.profileId,primary.protocol));
    for(const member of config.members)statements.push(env.DB.prepare('INSERT INTO agent_route_members(model_id,profile_id,upstream_model_id,enabled,priority,verified_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)').bind(id,member.profileId,member.upstreamModelId,1,member.priority));
    await env.DB.batch(statements);
    await audit(env,admin.id,'model_service_published',{model:id,profileIds:config.members.map(member=>member.profileId)});
    return reply({ok:true});
  }
  return reply({error:'方法不支持。'},405);
}
