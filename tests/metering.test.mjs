import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MODEL_SEEDS, costMicros, normalizedUsage, usageObserver, meteredProxy, settle } from '../worker/src/metering.js';
import { startConversationTurn } from '../worker/src/conversations.js';

const sql=new DatabaseSync(':memory:');
for(const name of fs.readdirSync('worker/migrations').filter(n=>n.endsWith('.sql')).sort()) sql.exec(fs.readFileSync(`worker/migrations/${name}`,'utf8'));
sql.exec("INSERT INTO accounts(id,email,password_hash,credit_balance) VALUES('test','test@example.invalid','unused',1000)");
const snapshot={model:'gpt-5.6-sol',price:MODEL_SEEDS[0].price,multiplierPpm:300000,usdCnyPpm:7000000};
assert.equal(costMicros({input_tokens:1000,output_tokens:100},snapshot),12600);
assert.equal(costMicros({input_tokens:1000,output_tokens:100,input_tokens_details:{cached_tokens:400,cache_write_tokens:100},output_tokens_details:{reasoning_tokens:90}},snapshot),9786);
assert.equal(normalizedUsage({prompt_tokens:1000,completion_tokens:100,prompt_tokens_details:{cached_tokens:400},cache_creation_input_tokens:100}).write,100,'Anthropic cache_creation_input_tokens fallback is metered');
assert.equal(normalizedUsage({prompt_tokens:1000,completion_tokens:100,prompt_tokens_details:{cached_tokens:400,cache_creation_input_tokens:150}}).write,150,'nested cache_creation_input_tokens is metered');
assert.equal(costMicros({input_tokens:1,output_tokens:0},snapshot),9);
assert.equal(costMicros({input_tokens:272001,output_tokens:2},snapshot),4569743);
for(const usage of [null,{}, {input_tokens:-1,output_tokens:1},{input_tokens:1,output_tokens:1,input_tokens_details:{cached_tokens:2}}])assert.throws(()=>normalizedUsage(usage));
const encoder=new TextEncoder(),observer=usageObserver();
const frame='data: '+JSON.stringify({type:'response.completed',response:{usage:{input_tokens:3,output_tokens:2}}})+'\n\n';
for(const byte of encoder.encode(frame))observer.push(new Uint8Array([byte]));
assert.equal(observer.finish().input_tokens,3);
const partial=usageObserver();partial.push(encoder.encode('data: {"type":"response.created","response":{"usage":{"input_tokens":1,"output_tokens":0}}}\n'));assert.equal(partial.finish(),null);

function statement(query){let values=[];return {bind(...args){values=args;return this;},async first(){return sql.prepare(query).get(...values)||null;},async all(){return {results:sql.prepare(query).all(...values)};},async run(){const result=sql.prepare(query).run(...values);return {meta:{changes:Number(result.changes)}};}};}
const env={DB:{prepare:statement,async batch(statements){sql.exec('BEGIN');try{const result=[];for(const s of statements)result.push(await s.run());sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}}};
const account=()=>sql.prepare("SELECT * FROM accounts WHERE id='test'").get();
const balance=()=>account().credit_balance*10000+account().credit_remainder_micros;
const reserve=(id,amount)=>sql.prepare('INSERT INTO metered_requests(id,account_id,channel,model,snapshot,reserved_micros) VALUES(?,?,?,?,?,?)').run(id,'test','web_chat',snapshot.model,JSON.stringify(snapshot),amount);
reserve('first',20000);reserve('second',20000);
assert.equal(account().billing_reserved_micros,40000);
await settle(env,'first',{input_tokens:1,output_tokens:0},snapshot);
assert.equal(balance(),9999991);assert.equal(account().billing_reserved_micros,20000);
await settle(env,'first',{input_tokens:1,output_tokens:0},snapshot);
assert.equal(balance(),9999991,'duplicate settlement is a no-op');
await settle(env,'second',null,snapshot,'refunded');
assert.equal(account().billing_reserved_micros,0);
assert.throws(()=>reserve('too-much',10000000),/BILLING_INSUFFICIENT/);
assert.equal(account().billing_reserved_micros,0,'failed reservation rolls back');
sql.exec("UPDATE accounts SET credit_balance=credit_balance+100 WHERE id='test'");assert.equal(balance(),10999991,'fen recharge preserves sub-fen remainder');
reserve('overrun',1);await settle(env,'overrun',{input_tokens:2000000,output_tokens:0},snapshot);
assert.equal(balance(),0);assert.equal(account().billing_reserved_micros,0);assert.equal(account().billing_blocked,0);
assert.deepEqual({...sql.prepare("SELECT state,review_reason,review_required FROM metered_requests WHERE id='overrun'").get()},{state:'completed',review_reason:'insufficient_balance',review_required:0});
sql.exec("UPDATE accounts SET credit_balance=1000,billing_blocked=0 WHERE id='test'");
for(const model of MODEL_SEEDS)sql.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json,enabled,web_enabled,agent_enabled) VALUES(?,?,?,?,?,?,?)').run(model.id,model.name,model.id,JSON.stringify(model.price),model===MODEL_SEEDS[0]?1:0,1,1);
sql.exec("INSERT INTO upstream_profiles(id,name,base_url,api_key_ciphertext,api_key_iv,key_hint,max_concurrency) VALUES('test-profile','test','https://upstream.invalid/v1','unused','unused','test',1),('test-profile-2','test-2','https://upstream-2.invalid/v1','unused','unused','test',1)");
sql.exec("INSERT INTO upstream_route_probes(profile_id,channel,model_id,status,metering_verified) VALUES('test-profile','web_chat','gpt-5.6-sol','ok',1),('test-profile-2','web_chat','gpt-5.6-sol','ok',1)");
const originalFetch=globalThis.fetch;let calls=0;const jobs=[];
globalThis.fetch=async(_url,init)=>{calls++;const payload=JSON.parse(init.body);assert.equal(payload.model,'gpt-5.6-sol');assert.equal(payload.stream_options.include_usage,true);return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
const makeRequest=()=>new Request('https://botgo.test/chat/stream',{method:'POST',headers:{'idempotency-key':'same-request-123456'}});
const options={accountId:'test',channel:'web_chat',body:{model:snapshot.model,messages:[{role:'user',content:'hi'}]},upstream:{profileId:'test-profile',baseUrl:'https://upstream.invalid/v1',apiKey:'test-only'}};
try{
  const conversationId=crypto.randomUUID();sql.prepare('INSERT INTO web_conversations(id,account_id,title) VALUES(?,?,?)').run(conversationId,'test','Integration');
  const persisted=await startConversationTurn(env,'test',{conversationId,requestId:'same-request-123456',content:'hi',model:snapshot.model});
  const response=await meteredProxy(makeRequest(),env,{waitUntil:p=>jobs.push(p)},{...options,body:persisted.body,history:persisted.history});
  assert.equal(response.status,200);assert.match(await response.text(),/OK/);await Promise.all(jobs);assert.equal(balance(),9987400);
  assert.equal(sql.prepare('SELECT answer FROM web_chat_turns WHERE request_id=?').get('same-request-123456').answer,'OK');
  assert.equal(sql.prepare('SELECT state FROM web_chat_turns WHERE request_id=?').get('same-request-123456').state,'completed');
  sql.prepare("UPDATE upstream_route_probes SET protocol='responses' WHERE profile_id='test-profile' AND channel='web_chat'").run();
  const responseCandidate={...options.upstream,protocol:'responses',upstreamModelId:snapshot.model};
  globalThis.fetch=async(url,init)=>{assert.match(url,/\/responses$/);const payload=JSON.parse(init.body);assert.equal(payload.input.at(-1).content,'responses');assert.equal(payload.messages,undefined);return new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',{headers:{'content-type':'text/event-stream'}});};
  const responsesTurn=await startConversationTurn(env,'test',{conversationId,requestId:'responses-stream-123456',content:'responses',model:snapshot.model});
  const responsesResult=await meteredProxy(new Request('https://botgo.test/chat/stream'),env,{waitUntil:p=>jobs.push(p)},{...options,upstream:responseCandidate,body:responsesTurn.body,history:responsesTurn.history});
  assert.equal(responsesResult.status,200);await responsesResult.text();await Promise.all(jobs);
  assert.equal(sql.prepare('SELECT answer FROM web_chat_turns WHERE request_id=?').get('responses-stream-123456').answer,'OK');
  sql.prepare("UPDATE upstream_route_probes SET protocol='chat' WHERE profile_id='test-profile' AND channel='web_chat'").run();
  const duplicate=await meteredProxy(makeRequest(),env,{waitUntil:p=>jobs.push(p)},options);assert.equal(duplicate.status,409);assert.equal(calls,1);assert.equal(account().billing_reserved_micros,0);
  // A full first profile is skipped atomically; the same endpoint with another key/profile is an independent candidate.
  reserve('held-profile-slot',1);
  sql.prepare("INSERT INTO upstream_leases(id,request_id,account_id,profile_id,expires_at) VALUES('held-lease','held-profile-slot','test','test-profile',datetime('now','+5 minutes'))").run();
  const pool=[options.upstream,{profileId:'test-profile-2',baseUrl:'https://upstream-2.invalid/v1',apiKey:'second-key'}];
  globalThis.fetch=async(url)=>{assert.equal(url,'https://upstream-2.invalid/v1/chat/completions');return new Response('data: {"usage":{"prompt_tokens":0,"completion_tokens":0}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
  const balanced=await meteredProxy(new Request('https://botgo.test/chat/stream',{headers:{'idempotency-key':'capacity-route-123456'}}),env,{waitUntil:p=>jobs.push(p)},{...options,candidates:pool,upstream:null});
  assert.equal(balanced.status,200);await balanced.text();await Promise.all(jobs);
  assert.equal(sql.prepare("SELECT json_extract(snapshot,'$.profileId') AS profile FROM metered_requests WHERE id=?").get('test:web_chat:capacity-route-123456').profile,'test-profile-2');
  await settle(env,'held-profile-slot',null,snapshot,'refunded');
  // 429 before any response bytes retries the next independently keyed member.
  const attempted=[];globalThis.fetch=async(url)=>{attempted.push(url);if(url.includes('upstream.invalid'))return new Response('',{status:429});return new Response('data: {"usage":{"prompt_tokens":0,"completion_tokens":0}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
  const failedOver=await meteredProxy(new Request('https://botgo.test/chat/stream',{headers:{'idempotency-key':'failover-route-123456'}}),env,{waitUntil:p=>jobs.push(p)},{...options,candidates:pool,upstream:null});
  assert.equal(failedOver.status,200);await failedOver.text();await Promise.all(jobs);assert.equal(attempted.length,2);
  // HTTP 200 followed by a broken body cannot prove the upstream did no work.
  let bodyAttempts=0;globalThis.fetch=async()=>{bodyAttempts++;if(bodyAttempts===1)return new Response(new ReadableStream({start(controller){controller.error(new Error('connection reset'));}}),{headers:{'content-type':'text/event-stream'}});return new Response('data: {"usage":{"prompt_tokens":0,"completion_tokens":0}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
  const firstByteFailover=await meteredProxy(new Request('https://botgo.test/chat/stream',{headers:{'idempotency-key':'first-byte-route-123456'}}),env,{waitUntil:p=>jobs.push(p)},{...options,candidates:pool,upstream:null});
  assert.equal(firstByteFailover.status,502);assert.equal((await firstByteFailover.json()).retryable,false);await Promise.all(jobs);assert.equal(bodyAttempts,1);
  // The lease trigger enforces the approved per-account limit independently from the legacy Agent limit of eight.
  reserve('held-account-1',1);reserve('held-account-2',1);
  sql.prepare("INSERT INTO upstream_leases(id,request_id,account_id,profile_id,expires_at) VALUES('account-lease-1','held-account-1','test','test-profile',datetime('now','+5 minutes'))").run();
  sql.prepare("INSERT INTO upstream_leases(id,request_id,account_id,profile_id,expires_at) VALUES('account-lease-2','held-account-2','test','test-profile-2',datetime('now','+5 minutes'))").run();
  const accountLimited=await meteredProxy(new Request('https://botgo.test/chat/stream',{headers:{'idempotency-key':'account-limit-123456'}}),env,{waitUntil:p=>jobs.push(p)},{...options,candidates:pool,upstream:null});
  assert.equal(accountLimited.status,429);assert.equal((await accountLimited.json()).code,'ACCOUNT_CONCURRENCY_LIMIT');
  await settle(env,'held-account-1',null,snapshot,'refunded');await settle(env,'held-account-2',null,snapshot,'refunded');
  const invalid=await meteredProxy(makeRequest(),env,{}, {...options,body:{...options.body,model:'unknown'}});assert.equal(invalid.status,400);
  globalThis.fetch=async()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  const missing=await meteredProxy(new Request('https://botgo.test/chat/stream'),env,{waitUntil:p=>jobs.push(p)},options);await missing.text();await Promise.all(jobs);assert.equal(balance(),9987400);assert.equal(sql.prepare('SELECT enabled FROM model_catalog WHERE id=?').get(snapshot.model).enabled,1,'missing usage must not disable a shared model');assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM metered_requests WHERE review_reason='missing_usage' AND state='refunded'").get().n,1,'missing usage is automatically refunded');
  let upstreamCancelled=false;
  globalThis.fetch=async()=>new Response(new ReadableStream({start(controller){controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));},cancel(){upstreamCancelled=true;}}),{headers:{'content-type':'text/event-stream'}});
  const interrupted=await startConversationTurn(env,'test',{conversationId,requestId:'interrupted-request-123456',content:'continue',model:snapshot.model});
  const stopped=await meteredProxy(new Request('https://botgo.test/chat/stream'),env,{waitUntil:p=>jobs.push(p)},{...options,history:interrupted.history});
  const downstream=stopped.body.getReader();await downstream.read();await downstream.cancel();await Promise.all(jobs);
  assert.equal(upstreamCancelled,true);assert.equal(account().billing_reserved_micros,0);assert.equal(balance(),9987400,'cancel without usage does not invent a fee');
  assert.equal(sql.prepare('SELECT enabled FROM model_catalog WHERE id=?').get(snapshot.model).enabled,1,'stopping one request must not disable the model for other users');
  assert.equal(sql.prepare('SELECT answer FROM web_chat_turns WHERE request_id=?').get('interrupted-request-123456').answer,'partial');
  assert.equal(sql.prepare('SELECT state FROM web_chat_turns WHERE request_id=?').get('interrupted-request-123456').state,'stopped');
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM metered_requests WHERE account_id='test' AND review_reason='client_cancelled' AND review_required=0").get().n,1,'a cancelled stream remains an audit record without entering manual review');
  // Even valid partial usage is audit-only on cancellation or explicit failure.
  const beforeFailure=balance();
  for(const reason of ['client_cancelled','stream_failed']){
    reserve(reason,10000);await settle(env,reason,{input_tokens:1000,output_tokens:100},snapshot,'refunded',false,reason);
    const row=sql.prepare('SELECT * FROM metered_requests WHERE id=?').get(reason);
    assert.equal(row.charged_micros,0);assert.equal(row.cost_micros,0);assert.ok(row.usage_json);assert.equal(row.review_required,0);
  }
  assert.equal(balance(),beforeFailure);assert.equal(account().billing_reserved_micros,0);
  globalThis.fetch=async()=>new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',{headers:{'content-type':'text/event-stream'}});
  const truncated=await meteredProxy(new Request('https://botgo.test/chat/stream'),env,{waitUntil:p=>jobs.push(p)},options);
  await assert.rejects(truncated.text());await Promise.all(jobs);assert.equal(balance(),beforeFailure,'EOF without a terminal event cannot charge');
  assert.equal(account().billing_reserved_micros,0);
}finally{globalThis.fetch=originalFetch;sql.close();}
console.log('Metering: migrations, precision, cache, reasoning, long context, atomic reserves, overrun, idempotency and SSE passed');
