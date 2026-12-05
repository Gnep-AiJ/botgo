const assert=require('node:assert/strict');
const {updateFetch}=require('../runtime/update-channel.cjs');
(async()=>{
  let payload={engine:'agent',release:{engine:'agent',version:'2.0.0-preview.2'}};
  const fetcher=updateFetch(async(_url,options)=>{assert.equal(options.headers.get('x-botgo-client-engine'),'agent');assert.equal(options.headers.get('authorization'),'Bearer bgdt_fixture');return Response.json(payload);});
  const call=()=>fetcher('https://botgo.win/api/desktop/releases/current',{headers:{authorization:'Bearer bgdt_fixture'}});
  assert.equal((await(await call()).json()).release.engine,'agent');
  payload={release:{version:'9.0.0'}};await assert.rejects(call,/客户端更新通道/);
  payload={engine:'opencode',release:{engine:'opencode',version:'9.0.0'}};await assert.rejects(call,/客户端更新通道/);
  payload={engine:'agent',release:null};assert.equal((await(await call()).json()).release,null);
  console.log('Agent update channel rejects legacy and other-engine installers');
})().catch(error=>{console.error(error);process.exitCode=1});
