(() => {
  const {api,jsonOptions,escapeHtml:esc}=window.BotGoAdmin;
  const root=document.querySelector('[data-admin-view="metering"]');
  let models=[],profiles=[],routes=[],imageModels=[],defaultImageModel=null,globalMultiplierPpm=null,busy=false,failedBindings=[];
  const savedModel=id=>models.find(item=>item.id===id);
  async function load(){
    if(busy||document.getElementById('admin-dashboard').hidden)return;
    busy=true;
    try{const [metering,upstreams,agent,images]=await Promise.all([api('/admin/metering'),api('/admin/upstreams'),api('/admin/opencode'),api('/admin/model-services/images')]);models=metering.models||[];globalMultiplierPpm=metering.settings?.multiplier_ppm??null;profiles=upstreams.upstreams||[];routes=agent.routes||[];imageModels=images.images||[];defaultImageModel=images.defaultModelId||null;render();}
    catch(error){root.innerHTML=`<section class="panel"><h2>模型服务加载失败</h2><p role="alert">${esc(error.message)}</p><button class="button secondary" data-retry>重试</button></section>`;root.querySelector('[data-retry]').onclick=()=>{busy=false;load();};}
    finally{busy=false;}
  }
  function render(){
    const ids=models.map(item=>item.id),globalMult=globalMultiplierPpm?Number((globalMultiplierPpm/1e6).toFixed(6)):'';
    root.innerHTML=`<div class="view-actions"><div><h2>模型服务</h2><p class="view-lead">管理模型、官方价与倍率</p></div><div><button class="button secondary" data-sync-prices>同步官网价格</button><button class="button secondary" data-test-all>测试全部</button><button class="button primary" data-import>更新模型/价格</button></div></div><section class="panel"><div class="data-table"><table class="service-table"><thead><tr><th>模型</th><th>官方价 输入 / 输出</th><th>倍率</th><th>状态</th><th>可用上游</th><th>操作</th></tr></thead><tbody>${ids.map(id=>{const model=savedModel(id),route=routes.find(item=>item.model_id===id),price=model?.price,customMult=model?.multiplier_ppm==null?'':String(Number((model.multiplier_ppm/1e6).toFixed(6)));const count=(route?.members||[]).filter(item=>item.enabled&&item.verified_at&&!item.retired_at).length;return `<tr><td data-label="模型"><div class="cell-stack"><strong>${esc(model?.name||id)}</strong><small>${esc(id)}</small></div></td><td data-label="官方价"><div class="cell-stack">${price?`<span>$${Number(price.input).toFixed(2)} / $${Number(price.output).toFixed(2)}</span>${price.date?`<small>${esc(price.date)}${price.parser==='workers_ai'?' · Workers AI':''}</small>`:''}`:'—'}</div></td><td data-label="倍率"><input class="multiplier-input" type="number" min="0.000001" max="100" step="0.000001" value="${esc(customMult)}" placeholder="${esc(globalMult)}" aria-label="${esc(id)} 倍率" data-model-multiplier="${esc(id)}"></td><td data-label="状态"><span class="status-pill ${model?.enabled&&route?.enabled?'success':'neutral'}">${model?.enabled&&route?.enabled?'已发布':'未上架'}</span></td><td data-label="可用上游">${count}</td><td data-label="操作"><button type="button" class="table-button danger" data-delete-model="${esc(id)}">删除</button></td></tr>`}).join('')}</tbody></table>${ids.length?'':'<p class="empty-state">暂无模型，点击“更新模型/价格”添加。</p>'}</div></section><section class="panel"><div class="view-actions"><div><h3>默认生图模型</h3><p class="view-lead">对话遇到生图需求时自动调用，用户无需选择</p></div><div><button type="button" class="button secondary" data-configure-image>配置默认生图模型</button></div></div><div class="data-table"><table class="service-table"><thead><tr><th>模型</th><th>官方价（文本入 / 图入 / 图出）</th><th>倍率</th><th>上游</th><th>状态</th><th>操作</th></tr></thead><tbody>${imageModels.map(item=>{const p=item.price,customImageMult=item.multiplier_ppm==null?'':String(Number((item.multiplier_ppm/1e6).toFixed(6)));return `<tr><td data-label="模型"><div class="cell-stack"><strong>${esc(item.name)}${item.model_id===defaultImageModel?' <span class="status-pill success">默认</span>':''}</strong><small>${esc(item.model_id)}</small></div></td><td data-label="官方价"><div class="cell-stack">${p?`<span>$${Number(p.textInput)} / $${Number(p.imageInput)} / $${Number(p.imageOutput)}</span>${item.billing_model_id&&item.billing_model_id!==item.model_id?`<small>按 ${esc(item.billing_model_id)} 计价</small>`:p.date?`<small>${esc(p.date)}</small>`:''}`:'—'}</div></td><td data-label="倍率"><input class="multiplier-input" type="number" min="0.000001" max="100" step="0.000001" value="${esc(customImageMult)}" placeholder="${esc(globalMult)}" aria-label="${esc(item.model_id)} 生图倍率" data-image-multiplier="${esc(item.model_id)}"></td><td data-label="上游">${esc(item.upstream_name||item.profile_id)}</td><td data-label="状态"><span class="status-pill ${item.enabled&&item.verified_at?'success':'neutral'}">${item.enabled&&item.verified_at?'已验证':'未验证'}</span></td><td data-label="操作"><span class="table-actions">${item.model_id!==defaultImageModel&&item.enabled&&item.verified_at?`<button type="button" class="table-button" data-default-image="${esc(item.model_id)}">设为默认</button>`:''}<button type="button" class="table-button danger" data-delete-image="${esc(item.model_id)}">删除</button></span></td></tr>`;}).join('')}</tbody></table>${imageModels.length?'':'<p class="empty-state">尚未配置默认生图模型，点击右上角“配置默认生图模型”即可完成。</p>'}</div></section><p class="action-status" data-status role="status"></p><dialog class="model-editor service-drawer" data-drawer></dialog>`;
    root.querySelector('[data-sync-prices]').onclick=syncActivePrices;
    root.querySelector('[data-import]').onclick=importDialog;
    root.querySelector('[data-configure-image]').onclick=configureImageDialog;
    root.querySelector('[data-test-all]').onclick=()=>testAll();
    root.querySelectorAll('[data-model-multiplier]').forEach(input=>input.onchange=()=>saveModelMultiplier(input));
    root.querySelectorAll('[data-image-multiplier]').forEach(input=>input.onchange=()=>saveImageMultiplier(input));
    root.querySelectorAll('[data-delete-model]').forEach(button=>button.onclick=()=>deleteModel(button.dataset.deleteModel));
    root.querySelectorAll('[data-delete-image]').forEach(button=>button.onclick=()=>deleteImageModel(button.dataset.deleteImage));
    root.querySelectorAll('[data-default-image]').forEach(button=>button.onclick=()=>setDefaultImageModel(button.dataset.defaultImage));
    async function saveImageMultiplier(input){
      const id=input.dataset.imageMultiplier,raw=input.value.trim(),status=root.querySelector('[data-status]');
      const multiplierPpm=raw===''?null:Math.round(Number(raw)*1e6);
      if(multiplierPpm!==null&&(!Number.isSafeInteger(multiplierPpm)||multiplierPpm<=0||multiplierPpm>100000000)){status.textContent='生图倍率无效。';return;}
      input.disabled=true;status.textContent='保存生图倍率中…';
      try{
        await api(`/admin/model-services/images/${encodeURIComponent(id)}/multiplier`,jsonOptions('PUT',{multiplierPpm}));
        const model=imageModels.find(item=>item.model_id===id);if(model)model.multiplier_ppm=multiplierPpm;
        input.value=multiplierPpm===null?'':String(Number((multiplierPpm/1e6).toFixed(6)));
        status.textContent=multiplierPpm===null?`${id} 已恢复默认倍率。`:`${id} 生图倍率已更新。`;
      }catch(error){status.textContent=`保存失败：${error.message}`;}
      finally{input.disabled=false;}
    }
  }
  async function saveModelMultiplier(input){
    const id=input.dataset.modelMultiplier,raw=input.value.trim(),status=root.querySelector('[data-status]');
    const multiplierPpm=raw===''?null:Math.round(Number(raw)*1e6);
    if(multiplierPpm!==null&&(!Number.isSafeInteger(multiplierPpm)||multiplierPpm<=0||multiplierPpm>100000000)){status.textContent='倍率无效。';return;}
    input.disabled=true;status.textContent='保存倍率中…';
    try{
      await api(`/admin/model-services/${encodeURIComponent(id)}/multiplier`,jsonOptions('PUT',{multiplierPpm}));
      const model=savedModel(id);if(model)model.multiplier_ppm=multiplierPpm;
      input.value=multiplierPpm===null?'':String(Number((multiplierPpm/1e6).toFixed(6)));
      status.textContent=multiplierPpm===null?`${id} 已恢复默认倍率。`:`${id} 倍率已更新。`;
    }catch(error){status.textContent=`保存失败：${error.message}`;}
    finally{input.disabled=false;}
  }
  async function syncActivePrices(){
    const button=root.querySelector('[data-sync-prices]'),status=root.querySelector('[data-status]');
    if(button)button.disabled=true;status.textContent='同步官方价格中…';
    try{
      const result=await api('/admin/model-services/sync-active',{method:'POST'});
      await load();
      root.querySelector('[data-status]').textContent=`已核对 ${result.checked||0} 个，更新 ${result.updated||0} 个`;
    }catch(error){status.textContent=`同步失败：${error.message}`;}
    finally{if(button)button.disabled=false;}
  }
  async function setDefaultImageModel(id){const status=root.querySelector('[data-status]');status.textContent='正在设置默认生图模型…';try{await api('/admin/model-services/images/default',jsonOptions('PUT',{modelId:id}));await load();root.querySelector('[data-status]').textContent='默认生图模型已更新。';}catch(error){status.textContent=`设置失败：${error.message}`;}}
  async function deleteImageModel(id){if(!confirm(`删除生图模型“${id}”？`))return;try{await api(`/admin/model-services/images/${encodeURIComponent(id)}`,{method:'DELETE'});await load();root.querySelector('[data-status]').textContent='生图模型已删除。';}catch(error){root.querySelector('[data-status]').textContent=`删除失败：${error.message}`;}}
  async function deleteModel(id){
    const model=savedModel(id);if(!confirm(`删除“${model?.name||id}”？\n\n将解除当前上游绑定，历史调用与账务记录仍保留。`))return;
    const status=root.querySelector('[data-status]');status.textContent='正在删除…';
    try{await api(`/admin/model-services/${encodeURIComponent(id)}`,{method:'DELETE'});await load();root.querySelector('[data-status]').textContent='模型已删除。';}
    catch(error){status.textContent=`删除失败：${error.message}`;}
  }
  const pickerCache=new Map(),groupNames={all:'全部',gpt:'GPT',claude:'Claude',gemini:'Gemini',grok:'Grok',image:'图片'};
  const groupOf=item=>item.imageEligible||item.reference?.imagePrice?'image':item.id.startsWith('claude-')?'claude':item.id.startsWith('gemini-')?'gemini':item.id.startsWith('grok-')?'grok':'gpt';
  const cacheKey=id=>'botgo-admin-model-list-v3:'+id;
  const profileStamp=profile=>JSON.stringify([profile?.baseUrl,profile?.updatedAt]);
  function readPickerCache(profile){
    try{
      const saved=pickerCache.get(profile.id)||JSON.parse(localStorage.getItem(cacheKey(profile.id))||'null');
      if(saved?.stamp!==profileStamp(profile)||!Number.isFinite(saved.listedAt)||Date.now()-saved.listedAt>10*60*1000||!Array.isArray(saved.models)||saved.models.length>1000||saved.models.some(item=>typeof item?.id!=='string'||!/^(gpt-|claude-|grok-|gemini-)[A-Za-z0-9._-]{1,123}$/.test(item.id)))return null;
      return saved;
    }catch{return null;}
  }
  function savePickerCache(profile,items,listedAt){
    const saved={stamp:profileStamp(profile),models:items,listedAt};pickerCache.set(profile.id,saved);
    try{localStorage.setItem(cacheKey(profile.id),JSON.stringify(saved));}catch{/* The current page still retains its list if browser storage is unavailable. */}
  }
  function rememberPickerSelection(dialog){
    try{localStorage.setItem('botgo-admin-model-selection',JSON.stringify({profileId:dialog.querySelector('[data-profile]').value,group:dialog.querySelector('[data-model-group]').value}));}catch{}
  }
  function rememberModelChecks(dialog){
    const state=dialog._picker;
    for(const input of dialog.querySelectorAll('[data-available] input[type="checkbox"]')){if(input.checked)state.selected.add(input.value);else state.selected.delete(input.value);}
    for(const select of dialog.querySelectorAll('[data-billing-for]'))state.billing.set(select.dataset.billingFor,select.value);
  }
  function visibleModels(dialog){const group=dialog.querySelector('[data-model-group]').value;return dialog._picker.items.filter(item=>group==='all'||groupOf(item)===group);}
  function renderAvailable(dialog){
    const target=dialog.querySelector('[data-available]'),items=visibleModels(dialog),state=dialog._picker;
    if(!dialog.querySelector('[data-profile]').value){target.textContent='请选择上游连接';return;}
    target.innerHTML=items.length?'<div class="model-choice-list">'+items.map(item=>{
      const image=item.reference?.imagePrice,supported=Boolean(item.official||item.imageEligible),isNew=supported&&!savedModel(item.id)&&!imageModels.some(model=>model.model_id===item.id);
      const note=item.official?esc(item.official.provider)+' · $'+Number(item.official.price?.input)+' / $'+Number(item.official.price?.output):image?'生图价 · 文本 $'+Number(image.textInput)+' / 图入 $'+Number(image.imageInput)+' / 图出 $'+Number(image.imageOutput):item.imageEligible?'需选择计价型号':'暂无官方价格';
      const status=item.verification?.status,label=status==='verified'?' · 已核价':status==='retained'?' · 保留旧价':status==='pinned'?' · 内置价':status==='cached'?' · 已缓存':'';
      const needsBilling=item.imageEligible&&!image,billing=needsBilling?officialImageChoices(item):[],choice=state.billing.get(item.id)||'';
      return '<div class="model-choice-row check-field '+(supported?'':'is-disabled')+(needsBilling?' has-billing':'')+'"><label><input type="checkbox" value="'+esc(item.id)+'" data-kind="'+(item.imageEligible?'image':'text')+'" '+(supported?'':'disabled')+' '+(state.selected.has(item.id)&&supported?'checked':'')+'><span><strong>'+esc(item.id)+(isNew?' <span class="status-pill success">可新增</span>':'')+'</strong><small>'+note+label+'</small></span></label>'+(needsBilling?'<select data-billing-for="'+esc(item.id)+'" aria-label="'+esc(item.id)+' 生图计价型号"><option value="">选择计价型号</option>'+billing.map(model=>'<option value="'+esc(model.id)+'" '+(choice===model.id?'selected':'')+'>按 '+esc(model.name)+'</option>').join('')+'</select>':'')+'</div>';
    }).join('')+'</div><p class="form-help">共 '+items.length+' 项 · <span data-selected-count>已选 '+state.selected.size+' 项</span> · $/1M tokens</p>':'<p class="empty-state">当前分组暂无模型</p>';
    target.onchange=()=>{rememberModelChecks(dialog);const count=target.querySelector('[data-selected-count]');if(count)count.textContent='已选 '+state.selected.size+' 项';};
  }
  function importDialog(){
    const dialog=root.querySelector('[data-drawer]');let last={};try{last=JSON.parse(localStorage.getItem('botgo-admin-model-selection')||'{}')||{};}catch{}
    const active=profiles.filter(profile=>!profile.retired);
    dialog._picker={items:[],selected:new Set(),billing:new Map()};dialog._request=0;
    dialog.innerHTML=`<div class="dialog-shell service-form"><div class="dialog-heading"><h2>更新模型与价格</h2><button type="button" class="icon-control" data-close aria-label="关闭">×</button></div><div class="field-row"><label>上游连接<select data-profile><option value="">选择上游连接</option>${active.map(profile=>`<option value="${esc(profile.id)}">${esc(profile.name)} · ${esc(profile.baseUrl)}</option>`).join('')}</select></label><label>模型分组<select data-model-group>${Object.entries(groupNames).map(([key,name])=>`<option value="${key}">${name}</option>`).join('')}</select></label></div><details><summary>高级设置</summary><label>接口协议<select data-protocol><option value="auto" selected>自动</option><option value="responses">Responses</option><option value="chat">Chat Completions</option></select></label></details><div data-available class="data-table"></div><p class="action-status" data-progress role="status"></p><div class="form-actions"><button type="button" class="button secondary" data-retry disabled>更新当前分组</button><button type="button" class="button primary" data-add disabled>测试并添加</button></div></div>`;
    const profile=dialog.querySelector('[data-profile]'),group=dialog.querySelector('[data-model-group]');
    if(active.some(item=>item.id===last.profileId))profile.value=last.profileId;if(Object.hasOwn(groupNames,last.group))group.value=last.group;
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    profile.onchange=()=>{dialog._picker={items:[],selected:new Set(),billing:new Map()};rememberPickerSelection(dialog);loadAvailable(dialog);};
    group.onchange=()=>{rememberModelChecks(dialog);rememberPickerSelection(dialog);renderAvailable(dialog);if(!dialog.dataset.loading)dialog.querySelector('[data-progress]').textContent='';};
    dialog.querySelector('[data-retry]').onclick=()=>loadAvailable(dialog,true);dialog.querySelector('[data-add]').onclick=()=>importSelected(dialog);
    dialog.addEventListener('close',()=>{dialog._request++;load();},{once:true});dialog.showModal();loadAvailable(dialog);
  }
  async function configureImageDialog(){
    const dialog=root.querySelector('[data-drawer]'),active=profiles.filter(profile=>!profile.retired);
    let last={};try{last=JSON.parse(localStorage.getItem('botgo-admin-model-selection')||'{}')||{};}catch{}
    const currentDefault=imageModels.find(item=>item.model_id===defaultImageModel)||imageModels[0];
    const initialProfileId=active.some(item=>item.id===currentDefault?.profile_id)?currentDefault.profile_id:active.some(item=>item.id===last.profileId)?last.profileId:(active[0]?.id||'');
    dialog._request=0;dialog._imageItems=[];
    dialog.innerHTML=`<form class="dialog-shell service-form" data-img-form><div class="dialog-heading"><h2>配置默认生图模型</h2><button type="button" class="icon-control" data-close aria-label="关闭">×</button></div><p class="form-help">选择上游与生图模型后将生成一张测试图验证用量并设为默认；用户对话遇到画图需求时自动调用，无需手动选择。</p><label>上游连接<select data-img-profile><option value="">选择上游连接</option>${active.map(profile=>`<option value="${esc(profile.id)}">${esc(profile.name)} · ${esc(profile.baseUrl)}</option>`).join('')}</select></label><label>生图模型<select data-img-model disabled><option value="">请先选择上游连接</option></select></label><div data-img-billing-wrap hidden><label>官方计价型号（别名必填）<select data-img-billing></select></label></div><div data-img-price-preview class="image-price-card" hidden></div><p class="action-status" data-img-status role="status"></p><div class="form-actions"><button type="button" class="button secondary" data-img-refresh hidden>刷新列表</button><button type="submit" class="button primary" data-img-submit disabled>测试并设为默认</button></div></form>`;
    const profileSelect=dialog.querySelector('[data-img-profile]'),modelSelect=dialog.querySelector('[data-img-model]'),billingWrap=dialog.querySelector('[data-img-billing-wrap]'),billingSelect=dialog.querySelector('[data-img-billing]'),preview=dialog.querySelector('[data-img-price-preview]'),statusEl=dialog.querySelector('[data-img-status]'),refreshBtn=dialog.querySelector('[data-img-refresh]'),submitBtn=dialog.querySelector('[data-img-submit]');
    if(initialProfileId)profileSelect.value=initialProfileId;
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    const syncSelectedImage=()=>{
      const item=dialog._imageItems.find(entry=>entry.id===modelSelect.value);
      if(!item){billingWrap.hidden=true;preview.hidden=true;submitBtn.disabled=true;return;}
      const price=item.reference?.imagePrice;
      if(price){
        billingWrap.hidden=true;
        preview.hidden=false;
        preview.innerHTML=`<strong>官方生图价 · ${esc(item.reference.name||item.id)}</strong><small>文本输入 $${Number(price.textInput)} · 图片输入 $${Number(price.imageInput)} · 图片输出 $${Number(price.imageOutput)} / 1M tokens（沿用上方模型倍率或全局倍率）</small>`;
        submitBtn.disabled=false;
      }else{
        const existing=imageModels.find(entry=>entry.model_id===item.id);
        const choices=officialImageChoices(item);
        billingSelect.innerHTML='<option value="">选择官方计价型号</option>'+choices.map(entry=>`<option value="${esc(entry.id)}">${esc(entry.name)}</option>`).join('');
        if(existing?.billing_model_id&&choices.some(entry=>entry.id===existing.billing_model_id))billingSelect.value=existing.billing_model_id;
        billingWrap.hidden=false;
        preview.hidden=false;
        preview.innerHTML='<strong>别名计价说明</strong><small>该模型暂无独立官方价，请为其指定对应的官方生图计价型号，并确认上游返回标准 token 用量。</small>';
        submitBtn.disabled=!billingSelect.value;
      }
    };
    const loadImageCandidates=async(forceRefresh=false)=>{
      const requestId=++dialog._request,profile=profiles.find(item=>item.id===profileSelect.value);
      if(!profile){dialog._imageItems=[];modelSelect.innerHTML='<option value="">请先选择上游连接</option>';modelSelect.disabled=true;refreshBtn.hidden=true;syncSelectedImage();statusEl.textContent='';return;}
      modelSelect.disabled=true;refreshBtn.hidden=false;refreshBtn.disabled=true;submitBtn.disabled=true;statusEl.textContent='读取生图模型列表中…';
      try{
        const cached=!forceRefresh?readPickerCache(profile):null;
        let modelsList=cached?.models;
        if(!modelsList){
          const result=await api('/admin/model-services/available?prices=cached&profileId='+encodeURIComponent(profile.id));
          if(!dialog.open||dialog._request!==requestId)return;
          modelsList=result.models||[];savePickerCache(profile,modelsList,Date.now());
        }
        const imageItems=modelsList.filter(item=>item.imageEligible||item.reference?.imagePrice);
        dialog._imageItems=imageItems;
        if(!imageItems.length){modelSelect.innerHTML='<option value="">当前上游未返回生图模型</option>';syncSelectedImage();statusEl.textContent='该上游未检测到生图模型，可点击“刷新列表”重试。';return;}
        modelSelect.innerHTML=imageItems.map(item=>{
          const p=item.reference?.imagePrice;
          return `<option value="${esc(item.id)}">${esc(item.id)}${p?` · $${Number(p.textInput)} / $${Number(p.imageInput)} / $${Number(p.imageOutput)}`:'（别名，需选计价）'}</option>`;
        }).join('');
        const preferred=imageItems.find(item=>item.id===defaultImageModel)||imageItems.find(item=>imageModels.some(saved=>saved.model_id===item.id))||imageItems.find(item=>item.reference?.imagePrice)||imageItems[0];
        if(preferred)modelSelect.value=preferred.id;
        modelSelect.disabled=false;statusEl.textContent='';syncSelectedImage();
      }catch(error){if(dialog.open&&dialog._request===requestId)statusEl.textContent=`读取失败：${error.message}`;}
      finally{if(dialog.open&&dialog._request===requestId)refreshBtn.disabled=false;}
    };
    profileSelect.onchange=()=>{try{localStorage.setItem('botgo-admin-model-selection',JSON.stringify({profileId:profileSelect.value,group:'image'}));}catch{}loadImageCandidates(false);};
    modelSelect.onchange=syncSelectedImage;
    billingSelect.onchange=()=>{submitBtn.disabled=!billingSelect.value;};
    refreshBtn.onclick=()=>loadImageCandidates(true);
    dialog.querySelector('[data-img-form]').onsubmit=async event=>{
      event.preventDefault();
      const item=dialog._imageItems.find(entry=>entry.id===modelSelect.value),profileId=profileSelect.value;
      if(!profileId||!item)return;
      const billingModelId=item.reference?.imagePrice?item.id:billingSelect.value;
      if(!billingModelId){statusEl.textContent='请先选择官方计价型号。';return;}
      submitBtn.disabled=true;refreshBtn.disabled=true;statusEl.textContent=`正在生成测试图并验证 ${item.id}…`;
      try{
        const result=await api('/admin/model-services/image-import',jsonOptions('POST',{profileId,modelId:item.id,billingModelId,setDefault:true}));
        if(!result.ok){statusEl.textContent=`测试失败：${result.code||'IMAGE_IMPORT_FAILED'}${result.upstreamStatus?' HTTP '+result.upstreamStatus:''}`;return;}
        dialog.close();await load();root.querySelector('[data-status]').textContent=`默认生图模型已设置为 ${result.model}。`;
      }catch(error){statusEl.textContent=`设置失败：${error.message}`;}
      finally{submitBtn.disabled=false;refreshBtn.disabled=false;}
    };
    dialog.addEventListener('close',()=>{dialog._request++;},{once:true});
    dialog.showModal();
    if(profileSelect.value)loadImageCandidates(false);
  }
  async function loadAvailable(dialog,refresh=false){
    const requestId=++dialog._request,profileControl=dialog.querySelector('[data-profile]'),groupControl=dialog.querySelector('[data-model-group]'),profile=profiles.find(item=>item.id===profileControl.value),target=dialog.querySelector('[data-available]'),progress=dialog.querySelector('[data-progress]');
    const current=()=>dialog.open&&dialog._request===requestId;
    const add=dialog.querySelector('[data-add]'),retry=dialog.querySelector('[data-retry]');
    if(!profile){delete dialog.dataset.loading;target.removeAttribute('aria-busy');renderAvailable(dialog);progress.textContent='';add.disabled=true;retry.disabled=true;return;}
    rememberModelChecks(dialog);rememberPickerSelection(dialog);
    const cached=readPickerCache(profile);
    if(!refresh&&cached){
      delete dialog.dataset.loading;target.removeAttribute('aria-busy');dialog._picker.items=cached.models;renderAvailable(dialog);
      progress.textContent='已读取缓存（'+new Date(cached.listedAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+'）';add.disabled=false;retry.disabled=false;
      try{
        const prices=await api('/admin/model-services/prices');if(!current())return;
        for(const updated of prices.models||[]){const item=dialog._picker.items.find(item=>item.id===updated.id);if(item)Object.assign(item,updated);}
        savePickerCache(profile,dialog._picker.items,cached.listedAt);rememberModelChecks(dialog);renderAvailable(dialog);
        progress.textContent='已读取缓存价';
      }catch{/* Saved list remains usable; explicit import still verifies price on the server. */}
      return;
    }
    const controls=refresh?[profileControl,groupControl,add,retry]:[add,retry];controls.forEach(control=>control.disabled=true);dialog.dataset.loading='1';target.setAttribute('aria-busy','true');
    if(!dialog._picker.items.length)target.textContent='读取列表中…';progress.textContent=refresh?'读取最新列表…':'读取列表中…';
    try{
      const result=await api('/admin/model-services/available?prices=cached&profileId='+encodeURIComponent(profile.id));if(!current())return;
      const items=result.models||[],listedAt=Date.now();dialog._picker.items=items;savePickerCache(profile,items,listedAt);renderAvailable(dialog);
      const updating=visibleModels(dialog);let checked=0,verified=0,retained=0,unverified=0,pinned=0;
      if(refresh)for(let index=0;index<updating.length;index+=5){
        progress.textContent='核对价格 '+Math.min(index+5,updating.length)+'/'+updating.length+'…';
        const batch=await api('/admin/model-services/refresh-prices',jsonOptions('POST',{modelIds:updating.slice(index,index+5).map(item=>item.id)}));if(!current())return;
        for(const updated of batch.models||[]){const item=items.find(item=>item.id===updated.id);if(item)Object.assign(item,updated);checked++;if(updated.verification.status==='verified')verified++;else if(updated.verification.status==='retained')retained++;else if(updated.verification.status==='pinned')pinned++;else unverified++;}
        savePickerCache(profile,items,listedAt);renderAvailable(dialog);
      }
      progress.textContent=refresh?(checked?'已更新：核对 '+verified+'/'+checked+(retained?' · 保留 '+retained:'')+(pinned?' · 内置 '+pinned:'')+(unverified?' · 未核价 '+unverified:''):'当前分组暂无模型'):'列表已读取';
    }catch(error){if(current()){renderAvailable(dialog);progress.textContent='更新失败：'+error.message;}}
    finally{if(current()){delete dialog.dataset.loading;target.removeAttribute('aria-busy');controls.forEach(control=>control.disabled=false);}}
  }

  async function importSelected(dialog){
    rememberModelChecks(dialog);
    const selected=dialog._picker.items.filter(item=>dialog._picker.selected.has(item.id)&&(item.official||item.imageEligible)).map(item=>({id:item.id,kind:item.imageEligible?'image':'text',billingModelId:dialog._picker.billing.get(item.id)|| (item.reference?.imagePrice?item.id:'')})),profileId=dialog.querySelector('[data-profile]').value,protocol=dialog.querySelector('[data-protocol]').value,progress=dialog.querySelector('[data-progress]'),button=dialog.querySelector('[data-add]');if(!selected.length){progress.textContent='先勾选模型。';return;}
    if(selected.some(item=>item.kind==='image'&&!item.billingModelId)){progress.textContent='请先为勾选的生图别名选择官方计价型号。';return;}
    button.disabled=true;let passed=0;const failed=[];for(let index=0;index<selected.length;index++){const item=selected[index];progress.textContent=`正在测试 ${index+1}/${selected.length}：${item.id}`;try{const image=item.kind==='image',result=await api(image?'/admin/model-services/image-import':'/admin/model-services/import',jsonOptions('POST',image?{profileId,modelId:item.id,billingModelId:item.billingModelId}:{profileId,modelId:item.id,protocol}));if(result.ok)passed++;else failed.push(`${item.id}：${result.code||'IMPORT_FAILED'}${result.upstreamStatus?' HTTP '+result.upstreamStatus:''}`);}catch(error){failed.push(`${item.id}：${error.message}`);}}
    button.disabled=false;const summary=`已添加 ${passed}/${selected.length}${failed.length?'；失败：'+failed.join('；'):''}`;progress.textContent=summary;if(passed){dialog.close();await load();root.querySelector('[data-status]').textContent=summary;}
  }
  function officialImageChoices(item){return Array.isArray(item.billingModels)?item.billingModels:[];}
  async function testAll(retry=false){
    const bindings=retry?failedBindings:routes.flatMap(route=>(route.members||[]).filter(member=>member.enabled).map(member=>({modelId:route.model_id,profileId:member.profile_id}))),status=root.querySelector('[data-status]'),button=root.querySelector('[data-test-all]');if(!bindings.length){status.textContent='暂无可测试的模型绑定。';return;}
    button.disabled=true;const failures=[],next=[];for(let index=0;index<bindings.length;index++){const item=bindings[index];status.textContent=`测试中 ${index+1}/${bindings.length}：${item.modelId}`;try{const result=await api('/admin/model-services/probe-binding',jsonOptions('POST',item));if(!result.ok){next.push(item);failures.push(`${item.modelId}：${result.code}${result.upstreamStatus?' HTTP '+result.upstreamStatus:''}${result.upstreamCode?' / '+result.upstreamCode:''}`);}}catch(error){next.push(item);failures.push(`${item.modelId}：${error.message}`);}}
    failedBindings=next;button.disabled=false;button.textContent=next.length?'重试失败项':'测试全部';button.onclick=()=>testAll(next.length>0);status.textContent=failures.length?`失败 ${failures.length}/${bindings.length}：${failures.join('；')}`:`全部 ${bindings.length} 条绑定测试通过。`;
  }
  window.addEventListener('botgo:admin-view',event=>{if(event.detail.view==='metering')load();});
  window.addEventListener('botgo:admin-view',async event=>{
    if(event.detail.view!=='billing')return;
    const target=document.getElementById('call-ledger'),anomalyTarget=document.getElementById('anomaly-ledger'),form=document.getElementById('global-metering-form'),status=document.getElementById('global-metering-status');
    try{const [response,anomalyData]=await Promise.all([api('/admin/metering'),api('/admin/metering/anomalies')]);const records=(response.ledger||[]).filter(item=>item.channel==='desktop_opencode'||item.channel==='public_api'),anomalies=anomalyData.anomalies||[];
      form.elements.multiplier.value=Number(response.settings.multiplier_ppm)/1e6;
      form.elements.usdCny.value=Number(response.settings.usd_cny_ppm)/1e6;
      form.elements.fxAuto.checked=!!response.settings.fx_auto;
      form.elements.usdCny.readOnly=form.elements.fxAuto.checked;
      document.getElementById('fx-updated-at').textContent=`汇率更新时间：${response.settings.fx_updated_at||'尚未自动更新'} · ${response.settings.fx_source||'初始值'}`;
      form.elements.fxAuto.onchange=()=>{form.elements.usdCny.readOnly=form.elements.fxAuto.checked;};
      form.onsubmit=async submitEvent=>{submitEvent.preventDefault();if(!form.reportValidity())return;const multiplierPpm=Math.round(Number(form.elements.multiplier.value)*1e6),usdCnyPpm=Math.round(Number(form.elements.usdCny.value)*1e6),fxAuto=form.elements.fxAuto.checked,button=form.querySelector('button[type="submit"]');button.disabled=true;status.textContent='保存中…';try{await api('/admin/metering/settings',jsonOptions('PUT',{multiplierPpm,usdCnyPpm,fxAuto}));status.textContent='已保存。新请求将使用当前设置。';}catch(error){status.textContent=`保存失败：${error.message}`;}finally{button.disabled=false;}};
      document.getElementById('anomaly-count').textContent=anomalies.length?`${anomalies.length} 条`:'无异常';
      anomalyTarget.innerHTML=anomalies.length?`<table><thead><tr><th>时间</th><th>账户</th><th>模型</th><th>原因</th><th>处理结果</th><th>扣费</th></tr></thead><tbody>${anomalies.map(item=>`<tr><td>${esc(item.created_at)}</td><td>${esc(item.account_id)}</td><td><strong>${esc(item.model)}</strong><small>${esc(item.channel)}</small></td><td>${esc(item.review_reason)}</td><td>${item.state==='refunded'?'已自动退款':esc(item.state)}</td><td>¥${(Number(item.charged_micros||0)/1e6).toFixed(6)}</td></tr>`).join('')}</tbody></table>`:'<p class="empty-state">暂无异常记录</p>';
      target.innerHTML=records.length?`<table><thead><tr><th>时间</th><th>模型</th><th>状态</th><th>消费金额</th><th>错误 / 用量</th></tr></thead><tbody>${records.map(item=>`<tr><td>${esc(item.created_at)}</td><td><div class="cell-stack"><strong>${esc(item.model)}</strong><small>${item.channel==='public_api'?'API':'客户端'}</small></div></td><td>${esc(item.state)}</td><td>¥${(Number(item.charged_micros||0)/1e6).toFixed(6)}</td><td><details><summary>查看</summary><pre>${esc(item.review_reason||item.usage_json||'无用量')}</pre></details></td></tr>`).join('')}</tbody></table>`:'<p class="empty-state">暂无调用记录</p>';
    }catch(error){status.textContent=`计费设置加载失败：${error.message}`;target.innerHTML=`<p role="alert">${esc(error.message)}</p>`;}
  });
  new MutationObserver(()=>{if(!document.getElementById('admin-dashboard').hidden)load();}).observe(document.getElementById('admin-dashboard'),{attributes:true,attributeFilter:['hidden']});
})();
