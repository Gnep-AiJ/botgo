import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MODEL_SEEDS, HOLD_SWEEP_CRON, costMicros, meteredProxy, releaseExpiredRequests } from '../worker/src/metering.js';

// Balance holds must not lock out users whose balance covers realistic usage,
// must keep the full worst-case hold when the balance allows it, must be
// released quickly after abandonment, and errors must never claim "no charge"
// after a request was already charged.
const sql=new DatabaseSync(':memory:');
for(const name of fs.readdirSync('worker/migrations').filter(n=>n.endsWith('.sql')).sort())sql.exec(fs.readFileSync(`worker/migrations/${name}`,'utf8'));
const model=MODEL_SEEDS[0];
for(const seed of MODEL_SEEDS)sql.prepare('INSERT INTO model_catalog(id,name,upstream_id,price_json,enabled,web_enabled,agent_enabled) VALUES(?,?,?,?,?,?,?)').run(seed.id,seed.name,seed.id,JSON.stringify(seed.price),seed===model?1:0,1,1);
sql.exec("UPDATE metering_settings SET multiplier_ppm=300000,usd_cny_ppm=7000000 WHERE id=1");
sql.exec("INSERT INTO upstream_profiles(id,name,base_url,api_key_ciphertext,api_key_iv,key_hint,max_concurrency) VALUES('p','p','https://upstream.invalid/v1','unused','unused','p',8)");
sql.exec("INSERT INTO upstream_route_probes(profile_id,channel,model_id,status,metering_verified) VALUES('p','web_chat','gpt-5.6-sol','ok',1)");
function statement(query){let values=[];return {bind(...args){values=args;return this;},async first(){return sql.prepare(query).get(...values)||null;},async all(){return {results:sql.prepare(query).all(...values)};},async run(){const result=sql.prepare(query).run(...values);return {meta:{changes:Number(result.changes)}};}};}
const env={DB:{prepare:statement,async batch(statements){sql.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}}};
const snapshot={price:model.price,multiplierPpm:300000,usdCnyPpm:7000000};
const upstream={profileId:'p',baseUrl:'https://upstream.invalid/v1',apiKey:'test-only'};
const body={model:model.id,max_tokens:16384,messages:[{role:'user',content:'hi'}]};
const worstCase=costMicros({input_tokens:new TextEncoder().encode(JSON.stringify(body)).length+4096,output_tokens:16384},{...snapshot,price:{...model.price,input:Math.max(model.price.input,model.price.write)}});
const account=id=>sql.prepare('SELECT * FROM accounts WHERE id=?').get(id);
const lastRow=id=>sql.prepare('SELECT * FROM metered_requests WHERE account_id=? ORDER BY rowid DESC LIMIT 1').get(id);
const jobs=[],ctx={waitUntil:p=>jobs.push(p)};
const stream=()=>new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
const originalFetch=globalThis.fetch;
try{
  globalThis.fetch=async()=>stream();
  // ¥0.40 cannot cover the 16k-token worst case (~¥0.69) but easily covers a
  // realistic answer; the request must be admitted instead of returning 402.
  const lowCents=40;assert.ok(lowCents*10000<worstCase,'fixture: balance is below the old worst-case hold');
  sql.prepare("INSERT INTO accounts(id,email,password_hash,credit_balance) VALUES('low','low@example.invalid','unused',?)").run(lowCents);
  const low=await meteredProxy(new Request('https://botgo.test/x',{method:'POST'}),env,ctx,{accountId:'low',channel:'web_chat',body,upstream});
  assert.equal(low.status,200,'low balance that covers realistic usage is admitted');await low.text();await Promise.all(jobs);
  const lowRow=lastRow('low');
  assert.ok(lowRow.reserved_micros<=lowCents*10000,'hold never exceeds the available balance');
  assert.equal(lowRow.state,'completed');assert.equal(account('low').billing_reserved_micros,0);
  assert.equal(lowRow.charged_micros,costMicros({input_tokens:10,output_tokens:5},snapshot),'charge equals actual usage');

  // Rich accounts keep the full worst-case hold so overruns stay covered.
  sql.prepare("INSERT INTO accounts(id,email,password_hash,credit_balance) VALUES('rich','rich@example.invalid','unused',100000)").run();
  const rich=await meteredProxy(new Request('https://botgo.test/x',{method:'POST'}),env,ctx,{accountId:'rich',channel:'web_chat',body,upstream});
  assert.equal(rich.status,200);await rich.text();await Promise.all(jobs);
  assert.equal(lastRow('rich').reserved_micros,worstCase,'sufficient balance keeps the worst-case hold');

  // Truly insufficient balance is rejected with the available amount spelled out.
  sql.prepare("INSERT INTO accounts(id,email,password_hash,credit_balance) VALUES('empty','empty@example.invalid','unused',1)").run();
  sql.exec("UPDATE accounts SET billing_reserved_micros=0 WHERE id='empty'");
  const empty=await meteredProxy(new Request('https://botgo.test/x',{method:'POST'}),env,ctx,{accountId:'empty',channel:'web_chat',body,upstream});
  assert.equal(empty.status,402);const emptyBody=await empty.json();
  assert.match(emptyBody.error,/可用余额 ¥0\.01/,'402 explains the available balance');
  assert.equal(emptyBody.code,'BILLING_UNAVAILABLE');

  // A long agent context (~900 KB ≈ 225k tokens) must be estimated from
  // tokens, not raw bytes: bytes-as-tokens crossed the long-context premium and
  // demanded ~¥19 from a ¥5 account whose real cost is a fraction of that.
  sql.prepare("INSERT INTO accounts(id,email,password_hash,credit_balance) VALUES('long','long@example.invalid','unused',500)").run();
  const longBody={model:model.id,messages:[{role:'user',content:'x'.repeat(900000)}]};
  const longContext=await meteredProxy(new Request('https://botgo.test/x',{method:'POST'}),env,ctx,{accountId:'long',channel:'web_chat',body:longBody,upstream});
  assert.equal(longContext.status,200,'a long context within a ¥5 balance is admitted');await longContext.text();await Promise.all(jobs);
  assert.ok(lastRow('long').reserved_micros<=5000000,'long-context hold stays within the balance');

  // Abandoned holds are returned after 5 minutes, not 10.
  sql.prepare("INSERT INTO metered_requests(id,account_id,channel,model,snapshot,reserved_micros,created_at) VALUES('stale','rich','web_chat',?,'{}',1000,datetime('now','-6 minutes'))").run(model.id);
  await releaseExpiredRequests(env);
  assert.deepEqual({...sql.prepare("SELECT state,review_reason FROM metered_requests WHERE id='stale'").get()},{state:'refunded',review_reason:'abandoned'});
  assert.equal(account('rich').billing_reserved_micros,0);

  // A charged JSON answer whose persistence fails must not say "未扣费".
  globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{content:'OK'}}],usage:{prompt_tokens:10,completion_tokens:5}}),{headers:{'content-type':'application/json'}});
  const history={async result(){throw new Error('D1 write failed');},async finish(){}};
  const charged=await meteredProxy(new Request('https://botgo.test/x',{method:'POST'}),env,ctx,{accountId:'rich',channel:'web_chat',body,upstream,history});
  const chargedBody=await charged.json();
  assert.equal(lastRow('rich').state,'completed');
  assert.doesNotMatch(chargedBody.error,/未扣费/,'a completed charge is never reported as free');
  assert.equal(chargedBody.code,'HISTORY_SAVE_FAILED');
}finally{globalThis.fetch=originalFetch;}

// Holds are swept every 5 minutes; heavy hourly/daily jobs keep their schedules.
assert.equal(HOLD_SWEEP_CRON,'*/5 * * * *');
assert.ok(JSON.parse(fs.readFileSync('worker/wrangler.jsonc','utf8').replace(/^\s*\/\/.*$/gm,'')).triggers.crons.includes(HOLD_SWEEP_CRON),'the 5-minute cron is deployed');
assert.match(fs.readFileSync('worker/src/index.js','utf8'),/event\.cron===HOLD_SWEEP_CRON\)\{ctx\.waitUntil\(releaseExpiredRequests\(env\)\);return;\}/,'the 5-minute cron only runs the hold sweep');
console.log('Billing holds: low-balance admission, worst-case cover, clear 402, 5-minute release and honest charge errors passed');
