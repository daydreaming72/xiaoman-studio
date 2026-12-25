'use strict';
const $ = s => document.querySelector(s);
function el(tag, cls, text) {
  const e=document.createElement(tag);
  if(cls)e.className=cls;
  if(text!==undefined)e.textContent=text;
  return e;
}
function stored(key,fallback) {
  try{
    return JSON.parse(localStorage.getItem(key))??fallback;
  }catch{return fallback;}
}
const drafts=stored('studio-drafts',{}), notes=stored('studio-notes-v2',{}), folds=stored('studio-folds-v4',{});
const auxiliaryTranslations=new Set();
function allTranslations(){
  for(const b of auxiliaryTranslations)if(!b.input.isConnected)auxiliaryTranslations.delete(b);
  return [...fieldBindings,...auxiliaryTranslations];
}
function addChinesePreview(input,parent){
  const out=el('div','translation');
  out.setAttribute('aria-label','触发词与角色设定中文释义');
  input.after(out);
  const b={input,out};
  auxiliaryTranslations.add(b);
  input.addEventListener('input',()=>scheduleTranslation(b));
  return b;
}
// One-time presentation cleanup; prompt content and workflow parameters are untouched.
if(!stored('studio-ui-v14',false)){
  for(const id of ['board:character-lock','board:other','board:storageCard'])folds[id]=true;
  localStorage.setItem('studio-folds-v4',JSON.stringify(folds));
  localStorage.setItem('studio-ui-v14','true');
}
let liveTranslation=stored('studio-live-translation',true), translationLexicon={}, translationTimer, translationRunning=false;
let translationConfig={protected_names:[]};
const translationCache=new Map(Object.entries(stored('studio-translation-tags-v2',stored('studio-translation-tags-v1',{}))).filter(([,value])=>typeof value==='string'&&/[\u3400-\u9fff]/.test(value)));
const translationFailures=new Map();
const translationWaiting=new Set();
let bridge, workflows=[], current='', switching=false, busy=false, fieldBindings=[], selectedImage=null, undo=null, selectedStyles=[], styleInserted={}, editingStyle=null, cancelling=false, submitInFlight=null;
let suppressedPromptTags=[];
function conflictTagKey(tag){
  return plainTag(tag).replaceAll('_',' ').replace(/\s+/g,' ').trim();
}
function effectiveTags(text){
  const removed=new Set(suppressedPromptTags.map(conflictTagKey));
  return splitTags(String(text||'')).filter(tag=>!removed.has(conflictTagKey(tag))).join(', ');
}
let settings={directories:{},directory_id:'default',triggers:{}};
const labels={text:'提示词',ckpt_name:'基础模型',lora_name:'LoRA 模型',strength_model:'模型强度',strength_clip:'提示词强度',width:'宽度',height:'高度',batch_size:'生成张数',seed:'随机种子',noise_seed:'随机种子',control_after_generate:'种子变化方式',steps:'采样步数',cfg:'提示词引导 CFG',sampler_name:'采样器',scheduler:'调度器',denoise:'重绘幅度',filename_prefix:'保存文件名前缀',upscale_method:'缩放算法',crop:'裁切方式',model_name:'放大模型',image:'参考图片',scale_by:'放大倍数'};
const titles={CheckpointLoaderSimple:'基础模型',LoraLoader:'LoRA 风格 / 角色',LoraLoaderModelOnly:'LoRA 模型',KSampler:'采样与重绘',EmptyLatentImage:'画布尺寸',LoadImage:'参考图片',ImageScale:'图片尺寸',UpscaleModelLoader:'放大模型',LatentUpscale:'潜空间放大',LatentUpscaleBy:'潜空间按倍数放大',SaveImage:'图片文件名'};
async function request(path,data) {
  const r=await fetch(path,data===undefined?{cache:'no-store'}:{cache:'no-store',method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const t=await r.text();
  if(r.ok&&!t)return {};
  let j;
  try{
    j=JSON.parse(t);
  }catch{throw Error(t.slice(0,500));}if(!r.ok)throw Error(j.error||JSON.stringify(j));
  return j;
}
function message(text,error=false){
  $('#message').textContent=text;
  $('#message').classList.toggle('error',error);
}
function ask(text,value=null,title='确认操作') {
  return new Promise(resolve=>{
    const d=$('#dialog');
    $('#dialogTitle').textContent=title;
    $('#dialogText').textContent=text;
    $('#dialogLabel').textContent=title.includes('提示词')?'方案名称':'工作流名称';
    $('#dialogInput').hidden=value===null;
    $('#dialogLabel').hidden=value===null;
    $('#dialogInput').value=value||'';
    d.returnValue='cancel';
    d.onclose=()=>resolve(d.returnValue==='ok'?(value===null?true:$('#dialogInput').value):null);
    d.showModal();
  });
}
function setBusy(value){
  busy=value;
  for(const e of document.querySelectorAll('main input,main select,main textarea,main button,header button,#import,.wf-row button'))e.disabled=value;
  $('#undoCompose').disabled=value||!undo;
  $('#run').disabled=value||!current;
}
// Typing only schedules a save: serializing the graph on every keystroke makes long prompts lag.
let rememberTimer,notesTimer;
function rememberSoon(){
  clearTimeout(rememberTimer);
  rememberTimer=setTimeout(()=>busy||switching?rememberSoon():remember(),400);
}
function persistNotesSoon(){
  clearTimeout(notesTimer);
  notesTimer=setTimeout(()=>busy||switching?persistNotesSoon():persistNotes(),400);
}
function persistNotes(){
  clearTimeout(notesTimer);
  if(!current||switching)return;
  notes[current]={idea:$('#idea').value,protected:$('#protected').value,suppressed_tags:[...suppressedPromptTags],semantic_mode:$('#semanticMode').value,semantic_instruction:$('#semanticInstruction').value,character_settings_version:3,character:$('#characterFeatures').value,outfit:$('#outfitFeatures').value,other_features:$('#otherFeatures').value,lockOutfit:$('#lockOutfit').checked,lockOther:$('#lockOther').checked,lockCharacter:$('#lockCharacter').checked,prompt_rules:structuredClone(promptRules||normalizedPromptRules()),selectedStyles:[...selectedStyles],styleInserted:structuredClone(styleInserted),selectedQuickTags:structuredClone(selectedQuickTags),quickInserted:structuredClone(quickInserted)};
  localStorage.setItem('studio-notes-v2',JSON.stringify({...stored('studio-notes-v2',{}),[current]:notes[current]}));
}
function remember(){
  clearTimeout(rememberTimer);
  if(!current||!bridge||switching||busy)return;
  drafts[current]=bridge.app.graph.serialize();
  localStorage.setItem('studio-drafts',JSON.stringify({...stored('studio-drafts',{}),[current]:drafts[current]}));
  persistNotes();
}
async function loadGraph(data){
  const r=await bridge.app.loadGraphData(data,true,true,bridge.workflow||null);
  if(r===false)throw Error('工作流载入失败，请到节点编辑器检查缺失节点或模型。');
  if(r&&typeof r==='object')bridge.workflow=r;
}
async function load(wf){
  if(busy||switching)return;
  remember();
  switching=true;
  try{
    await loadGraph(structuredClone(stored('studio-drafts',{})[wf.name]||drafts[wf.name]||wf.workflow));
    await refreshLoraCatalog();
    current=wf.name;
    localStorage.setItem('studio-last',current);
    $('#workflowName').textContent=current.replace(/\.json$/,'');
    $('#kind').textContent=wf.workflow.nodes.some(n=>n.type==='LoadImage')?'图生图':'文生图';
    const meta=stored('studio-notes-v2',{})[current]||notes[current]||wf.workflow.extra?.xiaoman_studio||{};
    suppressedPromptTags=Array.isArray(meta.suppressed_tags)?[...meta.suppressed_tags]:[];
    promptRules=normalizedPromptRules(meta.prompt_rules);
    $('#semanticMode').value=meta.semantic_mode||'structured';
    $('#semanticInstruction').value=meta.semantic_instruction||'';
    $('#semanticUnderstanding').textContent='';
    $('#idea').value=meta.idea||'';
    $('#protected').value=meta.protected||'';
    loadCharacterSettings(meta,wf);
    selectedStyles=(meta.selectedStyles||[]).filter(id=>settings.styles.some(style=>style.id===id));
    styleInserted=meta.styleInserted||{};
    selectedQuickTags={actions:[],scenes:[]};
    quickInserted={actions:{},scenes:{}};
    for(const group of ['actions','scenes']){
      selectedQuickTags[group]=(meta.selectedQuickTags?.[group]||[]).filter(id=>(settings[group]||[]).some(tag=>tag.id===id));
      quickInserted[group]=meta.quickInserted?.[group]||{};
    }
    undo=null;
    undoSettings=null;
    render();
    list();
    $('#composeStatus').textContent='整理后可核对提示词，再单独开始生成。';
    message('已载入工作流，参数沿用已保存设置或本机草稿。');
  }
  finally{
    switching=false;
    setBusy(false);
    persistNotes();
    remember();
  }
}
function list(){
  const q=$('#search').value.toLowerCase();
  $('#workflows').replaceChildren();
  $('#count').textContent=workflows.length;
  for(const wf of workflows.filter(w=>w.name.toLowerCase().includes(q))){
    const row=el('div','wf-row'+(current===wf.name?' active':'')),b=el('button','wf',wf.name.replace(/\.json$/,''));
    b.append(el('small','',wf.workflow.nodes.some(n=>n.type==='LoadImage')?'图生图 · 参考图创作':wf.workflow.nodes.some(n=>/Lora/i.test(n.type))?'文生图 · LoRA':'文生图'));
    b.onclick=()=>load(wf).catch(e=>message(e.message,true));
    const del=el('button','delete-wf','×');
    del.title='删除工作流（可恢复）';
    del.setAttribute('aria-label','删除工作流 '+wf.name);
    del.onclick=()=>removeWorkflow(wf).catch(e=>message(e.message,true));
    row.append(b,del);
    $('#workflows').append(row);
  }
}
async function removeWorkflow(wf){
  if(busy||switching||!await ask('将「'+wf.name.replace(/\.json$/,'')+'」移入回收区？模型和生成图片不会被删除。',null,'删除工作流'))return;
  await request('/studio/delete',{name:wf.name});
  const removed=current===wf.name;
  delete drafts[wf.name];
  delete notes[wf.name];
  const latestDrafts=stored('studio-drafts',{}),latestNotes=stored('studio-notes-v2',{});
  delete latestDrafts[wf.name];
  delete latestNotes[wf.name];
  localStorage.setItem('studio-drafts',JSON.stringify(latestDrafts));
  localStorage.setItem('studio-notes-v2',JSON.stringify(latestNotes));
  workflows=await request('/studio/workflows');
  if(removed){
    current='';
    if(workflows.length)await load(workflows[0]);
    else{
      await loadGraph({nodes:[],links:[],groups:[],version:0.4});
      $('#fields').replaceChildren();
      $('#saveFields').replaceChildren();
      $('#workflowName').textContent='暂无工作流，请导入或从回收区恢复';
      $('#run').disabled=true;
      $('#idea').value='';
      $('#protected').value='';
      fieldBindings=[];
      localStorage.removeItem('studio-last');
    }
  }
  list();
  message('工作流已移入回收区，可以随时恢复。');
}
async function renderTrash(){
  const items=await request('/studio/trash');
  $('#trashList').replaceChildren();
  if(!items.length)$('#trashList').append(el('p','note','回收区是空的。'));
  for(const item of items){
    const row=el('div','trash-row'),b=el('button','','恢复');
    b.onclick=async()=>{
      try{
        await request('/studio/restore',{id:item.id});
        workflows=await request('/studio/workflows');
        list();
        await renderTrash();
        if(!current)await load(workflows.find(w=>w.name===item.name));
        message('已恢复：'+item.name);
      }catch(e){
        $('#trashList').prepend(el('p','error',e.message));
      }
    };
    row.append(el('span','',item.name.replace(/\.json$/,'')),b);
    $('#trashList').append(row);
  }
}
function update(n,w,value){
  w.value=value;
  w.callback?.(value,bridge.app.canvas,n);
  n.setDirtyCanvas?.(true,true);
  rememberSoon();
}
function isNegative(n){
  return /negative|负面|反向/i.test(n.title)||Object.values(bridge.app.graph.links||{}).some(l=>l.origin_id===n.id&&bridge.app.graph.getNodeById(l.target_id)?.inputs?.[l.target_slot]?.name==='negative');
}
function loraKey(name){
  return String(name||'').replaceAll('\\','/');
}
function loraTriggerKey(name){
  const normalized=loraKey(name);
  return Object.prototype.hasOwnProperty.call(settings.triggers,normalized)?normalized:Object.keys(settings.triggers).find(key=>loraKey(key)===normalized);
}
function loraTriggers(name){
  const key=loraTriggerKey(name);
  return key===undefined?'':settings.triggers[key];
}
function activeLoras(){
  return bridge?bridge.app.graph._nodes.filter(n=>/LoraLoader/.test(n.type)&&n.mode!==2&&n.mode!==4&&n.widgets?.some(w=>/^strength_/.test(w.name)&&Number(w.value)!==0)).map(n=>n.widgets.find(w=>w.name==='lora_name')?.value).filter(Boolean).map(loraKey):[];
}
function triggerWords(){
  return [...new Set([...activeLoras().flatMap(name=>(loraTriggers(name)||'').split(/[,，;；\n]/)),...$('#protected').value.split(/[,，;；\n]/)].map(w=>w.trim()).filter(w=>w&&!suppressedPromptTags.some(tag=>conflictTagKey(tag)===conflictTagKey(w))))];
}
function showTriggers(){
  const words=triggerWords();
  for(const b of auxiliaryTranslations)if(b.input.isConnected)scheduleTranslation(b);
  $('#activeTriggers').textContent=words.length?'将原样保留：'+words.join(' · '):'选择 LoRA 后可在模型区填写触发词。已有英文专名和加权标签也会保留。';
  for(const binding of fieldBindings)scheduleTranslation(binding);
}
function render(){
  updatePromptRuleSummary();
  clearTimeout(translationTimer);
  translationWaiting.clear();
  const root=$('#fields');
  root.replaceChildren();
  $('#saveFields').replaceChildren();
  fieldBindings=[];
  const groups={prompts:[],model:[],basic:[],other:[],save:[]};
  for(const n of bridge.app.graph._nodes){
    if(n.mode===2||n.mode===4||!(n.widgets||[]).some(w=>['string','number','boolean'].includes(typeof w.value)))continue;
    const key=/CLIPTextEncode/.test(n.type)?'prompts':n.type==='SaveImage'?'save':/Loader.*|.*Loader/.test(n.type)&&n.type!=='LoadImage'?'model':/KSampler|EmptyLatent|LoadImage/.test(n.type)?'basic':'other';
    groups[key].push(n);
  }
  for(const[key,nodes]of Object.entries(groups)){
    if(!nodes.length&&key!=='model')continue;
    const card=el(key==='other'?'details':'section',key==='save'?'':'card');
    card.id=key==='save'?'saveParameters':key;
    if(key==='other')card.append(el('summary','','05　更多参数 · 高清放大 / 其他节点'));
    else if(key!=='save')card.append(el('h2','',{prompts:'02　绘图提示词',model:'03　基础模型与 LoRA',basic:'04　尺寸与采样设置'}[key]));
    for(const n of nodes){
      const box=el('div','node');
      box.dataset.nodeId=String(n.id);
      box.dataset.nodeType=n.type;
      box.append(el('div','node-title',(titles[n.type]||n.title||n.type)+' · #'+n.id));
      for(const w of n.widgets||[]){
        if(!['string','number','boolean'].includes(typeof w.value)||w.type==='button'||w.name.startsWith('$'))continue;
        const prompt=/CLIPTextEncode/.test(n.type),negative=prompt&&isNegative(n),wrap=el('div','field'),head=el('div','field-head'),label=el('label','',prompt?(negative?'负面提示词 · 不希望出现的内容':'正面提示词 · 画面内容与风格'):labels[w.name]||w.name);
        head.append(label);
        wrap.append(head);
        const values=typeof w.options?.values==='function'?w.options.values():w.options?.values;
        let input;
        if(Array.isArray(values)){
          input=el('select');
          for(const value of [...new Set([...values,w.value])]){
            const o=el('option','',String(value));
            o.value=value;
            input.append(o);
          }
        }
        else if(typeof w.value==='number'){
          input=el('input');
          input.type='number';
          input.step='any';
        }
        else if(typeof w.value==='boolean'){
          input=el('input');
          input.type='checkbox';
        }
        else input=el(w.name==='text'||w.options?.multiline===true?'textarea':'input');
        input.id='field-'+n.id+'-'+w.name;
        label.htmlFor=input.id;
        if(input.type==='checkbox')input.checked=w.value;
        else input.value=w.value;
        let binding;
        input.oninput=()=>{
          const value=typeof w.value==='number'?Number(input.value):typeof w.value==='boolean'?input.checked:input.value;
          update(n,w,value);
          if(binding){
            binding.source=value;
            binding.translated=null;
            if(!binding.negative)syncOutfitFromPositive();
            scheduleTranslation(binding);
          }
          if(['lora_name','ckpt_name'].includes(w.name))render();
          if(/^strength_/.test(w.name)){
            showTriggers();
            renderCompatibilityNotice();
          }
        };
        if(input.tagName==='TEXTAREA'||['ckpt_name','lora_name','image','filename_prefix','model_name'].includes(w.name))wrap.classList.add('wide');
        if(prompt){
          wrap.classList.add('bilingual-field');
          input.classList.add(negative?'negative':'positive');
          const height=stored('studio-text-heights',{})[negative?'negative':'positive'];
          if(height)input.style.height=height+'px';
          input.addEventListener('pointerup',()=>{
            const sizes=stored('studio-text-heights',{});
            sizes[negative?'negative':'positive']=input.offsetHeight;
            localStorage.setItem('studio-text-heights',JSON.stringify(sizes));
          });
        }
        wrap.append(input);
        if(prompt&&typeof w.value==='string'){
          const out=el('div','translation');
          out.setAttribute('aria-label',negative?'负面提示词实时中文释义':'正面提示词实时中文释义');
          binding={node:n,widget:w,input,out,negative,source:w.value,translated:null};
          fieldBindings.push(binding);
          const toEnglish=el('button','text-button','中 → 英');
          toEnglish.onclick=()=>translate(binding,'zh-en').catch(e=>message(e.message,true));
          const toChinese=el('button','text-button','英 → 中释义');
          toChinese.onclick=()=>scheduleTranslation(binding,0,true);
          head.append(toEnglish,toChinese);
          wrap.append(out);
        }
        if(n.type==='LoadImage'&&w.name==='image'){
          const upload=el('input');
          upload.type='file';
          upload.accept='image/*';
          upload.setAttribute('aria-label','上传参考图片');
          upload.style.marginTop='9px';
          upload.onchange=async()=>{
            try{
              if(!upload.files.length)return;
              const fd=new FormData();
              fd.append('image',upload.files[0]);
              fd.append('type','input');
              const response=await fetch('/upload/image',{method:'POST',body:fd});
              if(!response.ok)throw Error('参考图片上传失败。');
              const d=await response.json(),value=(d.subfolder?d.subfolder+'/':'')+d.name;
              if(input.tagName==='SELECT'){
                const o=el('option','',value);
                o.value=value;
                input.append(o);
              }
              input.value=value;
              update(n,w,value);
              message('参考图片已载入。');
            }catch(e){
              message(e.message,true);
            }
          };
          wrap.append(upload);
        }
        box.append(wrap);
      }
      if(/LoraLoader/.test(n.type)){
        const name=loraKey(n.widgets.find(w=>w.name==='lora_name')?.value);
        if(name){
          const field=el('div','field wide'),input=el('input'),label=el('label','','LoRA 触发词（整理时原样保留，可修改）');
          input.id='trigger-'+n.id;
          label.htmlFor=input.id;
          input.value=loraTriggers(name)||'';
          input.placeholder='按 LoRA 模型说明填写，用逗号分隔';
          input.oninput=()=>{
            settings.triggers[name]=input.value;
            showTriggers();
          };
          input.onchange=()=>request('/studio/settings',{triggers:{[name]:input.value}}).catch(e=>message(e.message,true));
          field.append(label,input);
          addChinesePreview(input,field);
          box.append(field);
        }
      }
      card.append(box);
    }
    if(key==='prompts'){
      const tagActions=el('div','actions wrap'),importText=el('button','','导入文字 Tags / TXT');
      importText.onclick=()=>openTextTags();
      const savePreset=el('button','','保存当前提示词方案'),library=el('button','','我的提示词方案');
      savePreset.onclick=saveCurrentPromptPreset;
      library.onclick=()=>openPromptPresets();
      tagActions.classList.add('prompt-tools');
      tagActions.append(importText,savePreset,library);
      card.insertBefore(tagActions,card.children[1]||null);
    }
    if(key==='model'){
      const actions=el('div','actions wrap'),b=el('button','','＋ 添加 LoRA'),online=el('button','','联网搜索 LoRA');
      b.onclick=()=>openLoraLibrary().catch(error=>message(error.message,true));
      online.onclick=openLoraSearch;
      const local=el('button','','本地 LoRA / 快捷删除');
      local.onclick=()=>openLoraLibrary().catch(error=>message(error.message,true));
      const auth=el('button','','平台授权');
      auth.onclick=()=>openPlatformAuth();
      const recommend=el('button','','✦ 推荐底模 / 一键切换');
      recommend.onclick=async()=>{
        if(!compatibilityIssues().some(i=>i.level==='risk')){
          message('当前没有已知底模冲突；信息未标注的 LoRA 暂时无法推荐，请查看作者说明。');
          return;
        }
        await confirmCompatibility(true);
      };
      actions.append(recommend,local,online,auth);
      const compatibility=el('div','compatibility-notice');
      compatibility.id='modelCompatibility';
      compatibility.setAttribute('aria-live','polite');
      card.append(actions,compatibility);
    }
    (key==='save'?$('#saveFields'):root).append(card);
  }
  renderStyleChips();
  if($('#prompts')){
    const control=el('label','check live-translation-toggle'),toggle=el('input');
    toggle.type='checkbox';
    toggle.checked=liveTranslation;
    toggle.onchange=()=>{
      liveTranslation=toggle.checked;
      localStorage.setItem('studio-live-translation',JSON.stringify(liveTranslation));
      for(const binding of fieldBindings){
        binding.forceTranslation=false;
        scheduleTranslation(binding);
      }
    };
    control.append(toggle,'实时中文释义');
    $('#prompts').querySelector('.shortcut-toolbars')?.before(control);
  }
  renderCompatibilityNotice();
  renderPerformanceTools();
  applyCollapsibles();
  showTriggers();
  for(const binding of allTranslations())scheduleTranslation(binding);
  if(busy)setBusy(true);
}
function translationNames(){
  const identities=triggerWords().map(word=>word.replace(/^\((.+):[+-]?(?:\d*\.?\d+)\)$/,'$1').trim()).filter(word=>translationLexicon[word.toLowerCase().replaceAll('_',' ').replace(/\s+/g,' ').trim()]===undefined&&!new RegExp(translationConfig.descriptive_pattern||'a^','i').test(word.replaceAll('_',' ')));
  return [...new Set([...identities,...(translationConfig.protected_names||[])])];
}
let namePatterns={key:null,list:[]};
function patternsFor(names){
  const key=names.join('\u001f');
  if(namePatterns.key!==key)namePatterns={key,list:[...names].filter(Boolean).sort((a,b)=>b.length-a.length).map(name=>new RegExp('(?<![A-Za-z0-9])'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?![A-Za-z0-9])','gi'))};
  return namePatterns.list;
}
function translationLatin(text,names=translationNames()){
  let value=String(text||'');
  for(const pattern of patternsFor(names))value=value.replace(pattern,'');
  value=value.replace(/https?:\/\/[^\s，,]+/gi,'').replace(/\b(?:JPEG|PNG|HDR|CG|RAW|SDXL|LoRA|CLIP|ISO\d+|[248]K|[23]D)\b/gi,'');
  return /[A-Za-z]/.test(value);
}
function translationComplete(source,value,names=translationNames()){
  return typeof value==='string'&&!!value.trim()&&!translationLatin(value,names)&&(/[\u3400-\u9fff]/.test(value)||!translationLatin(source,names));
}
function previewParts(b){
  const names=translationNames(),protectedWords=new Set(names.map(word=>word.toLowerCase()));
  return [...b.input.value.matchAll(/(?:[^,，\n()]|\([^)]*\))+/g)].map(match=>{
    const text=match[0],start=match.index+text.length-text.trimStart().length,end=start+text.trim().length;
    const tag=text.trim(),weighted=tag.match(/^\((.+):([+-]?(?:\d*\.?\d+))\)$/),plain=(weighted?weighted[1]:tag).trim(),rawKey=plain.toLowerCase(),key=rawKey.replaceAll('_',' ').replace(/\s+/g,' ').trim();
    const relevant=names.filter(name=>rawKey.includes(name.toLowerCase())).map(name=>name.toLowerCase()).sort(),cacheKey=key+(relevant.length?'|'+relevant.join('\u001f'):'');
    const direct=translationLexicon[key],preserved=protectedWords.has(rawKey)||/^https?:\/\/\S+$/i.test(plain)||!/[A-Za-z]/.test(plain)||(direct===undefined&&!translationLatin(plain,names));
    let value=preserved?plain:direct??translationCache.get(cacheKey);
    if(!preserved&&value!==undefined&&!translationComplete(plain,value,names)){
      translationCache.delete(cacheKey);
      value=undefined;
    }
    const failed=!preserved&&value===undefined?translationFailures.get(cacheKey):undefined;
    if(failed!==undefined)value=failed;
    return {start,end,source:b.input.value,plain,key,cacheKey,text:value===undefined?tag:weighted?'('+value+':'+weighted[2]+')':value,missing:value===undefined,incomplete:failed!==undefined,preserved:preserved&&/[A-Za-z]/.test(plain)};
  }).filter(part=>part.plain);
}
function paintTranslation(b,status=''){
  if(!b.input.isConnected)return [];
  if(!liveTranslation&&!b.forceTranslation){
    b.out.replaceChildren();
    return [];
  }
  const parts=previewParts(b);
  b.out.replaceChildren();
  if(!parts.length)return [];
  b.out.append(el('div','translation-caption','中文释义 · 点击定位对应英文'));
  const text=el('div','translation-text');
  for(const[index,part]of parts.entries()){
    if(index)text.append('，');
    const token=el('button','translation-tag '+(part.incomplete?'translation-untranslated':part.missing?'translation-pending':''),part.text);
    token.type='button';
    token.title='定位英文：'+part.source.slice(part.start,part.end);
    token.setAttribute('aria-label','定位英文：'+part.plain);
    token.onclick=()=>locateEnglish(b,part);
    if(b.selectedStart===part.start)token.classList.add('selected');
    text.append(token);
  }
  b.out.append(text);
  const missing=parts.filter(part=>part.missing),incomplete=parts.filter(part=>part.incomplete),preserved=parts.filter(part=>part.preserved);
  b.out.append(el('div','translation-status',status||(missing.length?'等待翻译 '+missing.length+' 个新增片段…':incomplete.length?incomplete.length+' 个片段暂未译出（也可能是专名），可点“英 → 中释义”重试。':'已同步 · 常用词 / 本地缓存'+(preserved.length?' · '+preserved.length+' 个专名或格式标记保持原样':''))));
  return missing;
}
function scheduleTranslation(b,delay=450,force=false){
  b.forceTranslation=force;
  b.translationError=false;
  if(force)for(const part of previewParts(b))translationFailures.delete(part.cacheKey);
  const missing=paintTranslation(b);
  translationWaiting.delete(b);
  if(!missing.length)return;
  translationWaiting.add(b);
  clearTimeout(translationTimer);
  translationTimer=setTimeout(pumpTranslations,delay);
}
async function pumpTranslations(){
  if(translationRunning)return;
  const bindings=[...translationWaiting].filter(b=>b.input.isConnected&&(liveTranslation||b.forceTranslation));
  translationWaiting.clear();
  if(!bindings.length)return;
  const unknown=[...new Map(bindings.flatMap(b=>paintTranslation(b,'正在翻译新增片段，仍可继续编辑…')).map(part=>[part.cacheKey,part])).values()];
  if(!unknown.length)return;
  translationRunning=true;
  try{
    for(let offset=0;offset<unknown.length;offset+=12){
      const batch=unknown.slice(offset,offset+12),needed=new Set(allTranslations().filter(b=>liveTranslation||b.forceTranslation).flatMap(b=>previewParts(b).filter(part=>part.missing).map(part=>part.cacheKey)));
      const items=batch.filter(part=>needed.has(part.cacheKey));
      if(!items.length)continue;
      const names=translationNames(),result=await request('/studio/translate',{texts:items.map(part=>part.plain),direction:'en-zh',protected:names});
      if(!Array.isArray(result.texts)||result.texts.length!==items.length)throw Error('翻译服务需要更新，请重新启动工作台。');
      const incomplete=new Set(result.untranslated||[]);
      items.forEach((part,index)=>{
        const value=result.texts[index];
        if(incomplete.has(index)||!translationComplete(part.plain,value,names)){
          translationFailures.set(part.cacheKey,value||part.plain);
          translationCache.delete(part.cacheKey);
        }else{
          translationCache.set(part.cacheKey,value);
          translationFailures.delete(part.cacheKey);
        }
      });
      while(translationCache.size>2000)translationCache.delete(translationCache.keys().next().value);
      while(translationFailures.size>1000)translationFailures.delete(translationFailures.keys().next().value);
      try{
        localStorage.setItem('studio-translation-tags-v2',JSON.stringify(Object.fromEntries(translationCache)));
      }catch{}
      for(const b of allTranslations())paintTranslation(b);
    }
  }catch(error){
    for(const b of bindings)if(b.input.isConnected){
      b.translationError=true;
      paintTranslation(b,'暂未完成：'+error.message+'；可点“英 → 中释义”重试。');
    }
  }
  finally{
    translationRunning=false;
    if(translationWaiting.size)translationTimer=setTimeout(pumpTranslations,450);
  }
}

async function translate(b,direction){
  if(busy)return;
  setBusy(true);
  const source=b.input.value;
  b.out.textContent='正在本地翻译英文…';
  try{
    const d=await request('/studio/translate',{text:source,direction,protected:triggerWords()});
    if(source!==b.input.value)throw Error('内容已修改，请重新翻译。');
    update(b.node,b.widget,d.text);
    b.input.value=d.text;
    scheduleTranslation(b,0);
  }finally{
    setBusy(false);
    remember();
  }
}
async function organize(){
  const positive=fieldBindings.find(b=>!b.negative),negative=fieldBindings.find(b=>b.negative);
  if(!positive)throw Error('这个工作流没有常规文本编码节点，请在节点编辑器中处理提示词。');
  if(!$('#idea').value.trim())throw Error('请先输入你想画的内容。');
  const result=await streamCompose({semantic_mode:$('#semanticMode').value,semantic_instruction:$('#semanticInstruction').value,idea:$('#idea').value,positive:positive.widget.value,negative:negative?.widget.value||'',triggers:triggerWords().join(', '),character:$('#lockCharacter').checked?$('#characterFeatures').value:'',style:activeStyleText(),quick_tags:activeQuickText(),outfit:$('#outfitFeatures').value,outfit_locked:$('#lockOutfit').checked,other_features:$('#otherFeatures').value,other_locked:$('#lockOther').checked,prompt_rules:promptRules||normalizedPromptRules()});
  $('#semanticUnderstanding').textContent=(result.understanding?'本次理解：'+result.understanding:'')+(result.overridden_tags?.length?' 已按本次描述覆盖：'+result.overridden_tags.join('、'):'');
  undoSettings={outfit:$('#outfitFeatures').value,character:$('#characterFeatures').value,other:$('#otherFeatures').value,suppressed:[...suppressedPromptTags],applied:structuredClone(appliedSettingGroups)};
  undo=fieldBindings.map(b=>({id:b.node.id,name:b.widget.name,value:b.widget.value}));
  suppressedPromptTags=[...new Set([...suppressedPromptTags,...(result.overridden_tags||[])])];
  positive.widget.value=result.positive;
  if(result.character!==undefined)$('#characterFeatures').value=[...new Set(splitTags(result.character+', '+settingGroups(result.positive).character))].join(', ');
  if(result.other_features!==undefined)$('#otherFeatures').value=result.other_features;
  $('#outfitFeatures').value=result.outfit??settingGroups(result.positive).outfit;
  appliedSettingGroups={character:$('#characterFeatures').value,outfit:$('#outfitFeatures').value,other:$('#otherFeatures').value};
  if(negative){
    if($('#fillNegative').checked)negative.widget.value=result.negative;
    else {
      const removedNegative=new Set((result.overridden_negative_tags||[]).map(conflictTagKey));
      negative.widget.value=splitTags(negative.widget.value).filter(tag=>!removedNegative.has(conflictTagKey(tag))).join(', ');
    }
  }
  render();
  setComposeProgress('done','已完成 · 冲突内容以本次自然语言为准'+(result.metrics?' · '+result.metrics.seconds+' 秒':''));
  message('提示词已整理，可点击中文定位英文；撤销可恢复本次整理前的内容。');

}
function setDefaultLoraStrength(node){
  for(const widget of node?.widgets||[])if(widget.name==='strength_model'||widget.name==='strength_clip')widget.value=0.8;
}
async function addLora(){
  try{
    const lg=$('#native').contentWindow.LiteGraph;
    if(!lg)throw Error('请在节点编辑器添加 LoRA 节点，再返回工作台。');
    const g=bridge.app.graph,n=lg.createNode('LoraLoader'),source=g._nodes.filter(x=>x.type==='LoraLoader').at(-1)||g._nodes.find(x=>x.type==='CheckpointLoaderSimple');
    if(!source)throw Error('这个工作流请在节点编辑器中连接 LoRA。');
    const links=Object.values(g.links).filter(l=>l.origin_id===source.id&&['MODEL','CLIP'].includes(l.type)).map(l=>({...l}));
    setDefaultLoraStrength(n);
    g.add(n);
    source.connect(0,n,0);
    source.connect(1,n,1);
    for(const l of links)n.connect(l.type==='MODEL'?0:1,g.getNodeById(l.target_id),l.target_slot);
    n.pos=[source.pos[0]+350,source.pos[1]];
    remember();
    render();
    message('已接入 LoRA；填写触发词后，整理描述时会原样保留。');
  }catch(e){
    message(e.message,true);
  }
}
function applySettings(d){
  settings=d;
  $('#outputDirectory').value=settings.directories[settings.directory_id];
  $('#directoryStatus').textContent='当前生效：'+$('#outputDirectory').value+'。只影响接下来从工作台提交的任务。';
  $('#directoryStatus').classList.remove('error');
}
async function setDirectory(path){
  try{
    applySettings(await request('/studio/settings',{output_directory:path}));
    message('图片保存位置已应用。');
  }catch(e){
    $('#directoryStatus').textContent=e.message;
    $('#directoryStatus').classList.add('error');
    throw e;
  }
}
// Whole-word match: "shu" must not count as present just because the prompt contains "shutter".
function containsTrigger(text,word){
  const escaped=word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?<![A-Za-z0-9_])'+escaped+'(?![A-Za-z0-9_])','i').test(text);
}
async function run(){
  if(busy||cancelling||!current)return;
  remember();
  setBusy(true);
  const originals=[];
  try{
    const loraCatalog=await refreshLoraCatalog(),accepted=new Set(loraCatalog.comfy_names||loraCatalog.files.map(file=>file.comfy_name||file.name));
    for(const node of bridge.app.graph._nodes)if(/LoraLoader/.test(node.type)&&node.mode!==2&&node.mode!==4){
      const name=node.widgets?.find(widget=>widget.name==='lora_name')?.value;
      if(name&&!accepted.has(name))throw Error('找不到本地 LoRA：'+name+'。请从本地 LoRA 重新选择，或移除该节点。');
    }
    renderCompatibilityNotice();
    if(!await confirmCompatibility())return;
    if($('#outputDirectory').value.trim()!==settings.directories[settings.directory_id])await setDirectory($('#outputDirectory').value);
    const words=triggerWords();
    for(const b of fieldBindings){
      originals.push([b,b.widget.value]);
      let text=b.input.value;
      if(!b.negative)for(const word of words)if(!containsTrigger(text,word))text=word+', '+text;
      b.widget.value=text;
    }
    for(const n of bridge.app.graph._nodes){
      const mode=n.widgets?.find(w=>w.name==='control_after_generate')?.value;
      for(const w of n.widgets||[]){
        if(!['seed','noise_seed'].includes(w.name))continue;
        if(mode==='randomize')w.value=Math.floor(Math.random()*2**48);
        if(mode==='increment')w.value+=1;
        if(mode==='decrement')w.value-=1;
      }
    }
    const p=await bridge.app.graphToPrompt();
    for(const n of Object.values(p.output))if(n.class_type==='SaveImage'){
      n.class_type='ChineseStudioSaveImage';
      n.inputs.directory_id=settings.directory_id;
    }
    $('#status').textContent='正在切换到绘图，释放文字模型显存…';
    submitInFlight=bridge.api.queuePrompt(0,p);
    await submitInFlight;
    submitInFlight=null;
    message('已加入本地队列。保存到：'+settings.directories[settings.directory_id]);
    $('#status').textContent='已提交，正在生成…';
    $('#progress').style.width='0%';
  }catch(e){
    message('生成未提交：'+(e.message||JSON.stringify(e)),true);
    if($('#composeStatus').textContent.startsWith('正在'))$('#composeStatus').textContent='整理未完成，请检查错误信息后重试。';
  }
  finally{
    submitInFlight=null;
    for(const[b,value]of originals)b.widget.value=value;
    for(const n of bridge.app.graph._nodes)for(const w of n.widgets||[])if(['seed','noise_seed'].includes(w.name)){
      const input=document.getElementById('field-'+n.id+'-'+w.name);
      if(input)input.value=w.value;
    }
    setBusy(false);
    remember();
  }
}
function imageURL(im){
  if(im.directory_id)return '/studio/image?'+new URLSearchParams({directory_id:im.directory_id,file:[im.subfolder==='.'?'':im.subfolder,im.filename].filter(Boolean).join('/')});
  return '/view?'+new URLSearchParams({filename:im.filename,subfolder:im.subfolder||'',type:im.type||'output'});
}
function view(im){
  const url=imageURL(im);
  selectedImage=url;
  const picture=el('img');
  picture.src=url;
  picture.alt='生成作品 '+im.filename;
  $('#preview').replaceChildren(picture);
  const a=el('a','','下载原图');
  a.href=url;
  a.download=im.filename;
  const open=el('a','','查看大图 ↗');
  open.href=url;
  open.target='_blank';
  const remove=el('button','text-button danger','删除图片');
  remove.onclick=()=>deleteImage(im).catch(e=>message(e.message,true));
  $('#imageActions').replaceChildren(a,open,remove);
}
function thumbnailURL(im){
  const parameters=new URLSearchParams({filename:im.filename,subfolder:im.subfolder||'',type:im.type||'output'});
  if(im.directory_id)parameters.set('directory_id',im.directory_id);
  return '/studio/thumb?'+parameters;
}
// One finished image fires several events; merge them into a single gallery refresh.
let historyTimer,historyVersion=0;
function historySoon(){
  clearTimeout(historyTimer);
  historyTimer=setTimeout(history,200);
}
async function history(){
  clearTimeout(historyTimer);
  const version=++historyVersion;
  try{
    const[h,recent]=await Promise.all([request('/history?max_items=30'),request('/studio/recent')]);
    const entries=Object.values(h).sort((a,b)=>(b.prompt?.[0]||0)-(a.prompt?.[0]||0));
    const live=entries.flatMap(x=>Object.values(x.outputs||{}).flatMap(o=>[...(o.studio_images||[]),...(o.images||[])]));
    let imgs=[...live,...recent].filter((v,i,a)=>a.findIndex(x=>x.filename===v.filename&&(x.subfolder==='.'?'':x.subfolder||'')===(v.subfolder==='.'?'':v.subfolder||'')&&(x.directory_id||'default')===(v.directory_id||'default'))===i);
    imgs=await request('/studio/images-existing',{images:imgs});
    if(version!==historyVersion)return;
    $('#gallery').replaceChildren();
    for(const im of imgs.slice(0,30)){
      const tile=el('div','gallery-item'),b=el('button','thumbnail'),p=el('img');
      p.onerror=()=>{
        p.onerror=null;
        p.src=imageURL(im);
      };
      p.loading='lazy';
      p.decoding='async';
      p.src=thumbnailURL(im);
      p.alt=im.filename;
      b.title=im.filename;
      b.onclick=()=>view(im);
      b.append(p);
      const del=el('button','gallery-delete','×');
      del.title='删除图片（可恢复）';
      del.setAttribute('aria-label','删除图片 '+im.filename);
      del.onclick=e=>{
        e.stopPropagation();
        deleteImage(im).catch(error=>message(error.message,true));
      };
      tile.append(b,del);
      $('#gallery').append(tile);
    }
    if(imgs.length&&!selectedImage)view(imgs[0]);
  }catch(e){
    message(e.message,true);
  }
}
function initLayout(){
  const layout=stored('studio-layout-v2',{sidebar:226,preview:35,height:68});
  const apply=()=>{
    const maxSide=Math.max(150,window.innerWidth-710),side=Math.max(150,Math.min(layout.sidebar,maxSide)),maxPreview=Math.max(22,(window.innerWidth-side-380)/window.innerWidth*100);
    document.documentElement.style.setProperty('--sidebar',side+'px');
    document.documentElement.style.setProperty('--preview',Math.max(22,Math.min(layout.preview,maxPreview))+'%');
    document.documentElement.style.setProperty('--preview-height',layout.height+'%');
  };
  const save=()=>localStorage.setItem('studio-layout-v2',JSON.stringify(layout));
  for(const[selector,type]of [['#sidebarGrip','sidebar'],['#previewGrip','preview'],['#historyGrip','height']]){
    const grip=$(selector),change=(event,delta=null)=>{
      if(type==='sidebar')layout.sidebar=Math.max(150,Math.min(window.innerWidth-710,delta===null?event.clientX:layout.sidebar+delta));
      if(type==='preview')layout.preview=Math.max(22,Math.min(60,delta===null?(window.innerWidth-event.clientX)/window.innerWidth*100:layout.preview-delta/10));
      if(type==='height'){
        const box=$('#result').getBoundingClientRect();
        layout.height=Math.max(32,Math.min(86,delta===null?(event.clientY-box.top)/box.height*100:layout.height+delta/5));
      }
      apply();
    };
    grip.onpointerdown=e=>{
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('dragging');
      document.body.classList.add('dragging');
    };
    grip.onpointermove=e=>{
      if(grip.hasPointerCapture(e.pointerId))change(e);
    };
    const finish=()=>{
      grip.classList.remove('dragging');
      document.body.classList.remove('dragging');
      save();
    };
    grip.onpointerup=finish;
    grip.onpointercancel=finish;
    grip.onkeydown=e=>{
      if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)){
        e.preventDefault();
        change(null,['ArrowRight','ArrowDown'].includes(e.key)?10:-10);
        save();
      }
    };
  }
  $('#layoutReset').onclick=()=>{
    Object.assign(layout,{sidebar:226,preview:35,height:68});
    document.body.classList.remove('no-sidebar','no-preview');
    $('#toggleWorkflows').setAttribute('aria-expanded','true');
    $('#togglePreview').setAttribute('aria-expanded','true');
    apply();
    save();
  };
  $('#toggleWorkflows').onclick=()=>{
    document.body.classList.toggle('no-sidebar');
    $('#toggleWorkflows').setAttribute('aria-expanded',String(!document.body.classList.contains('no-sidebar')));
  };
  $('#togglePreview').onclick=()=>{
    document.body.classList.toggle('no-preview');
    $('#togglePreview').setAttribute('aria-expanded',String(!document.body.classList.contains('no-preview')));
  };
  window.addEventListener('resize',apply);
  apply();
  for(const a of document.querySelectorAll('.guide a'))a.onclick=e=>{
    e.preventDefault();
    const target=$(a.getAttribute('href'));
    if(!target)return;
    if(target.tagName==='DETAILS')target.open=true;
    target.scrollIntoView({behavior:'smooth',block:'start'});
    for(const x of document.querySelectorAll('.guide a'))x.classList.toggle('active',x===a);
  };
}
$('#search').oninput=list;
$('#idea').oninput=persistNotesSoon;
$('#protected').oninput=()=>{
  persistNotes();
  showTriggers();
};
$('#compose').onclick=async()=>{
  if(busy)return;
  remember();
  setBusy(true);
  try{
    await organize();
  }catch(e){
    setComposeProgress('error',e.message);
    message(e.message,true);
  }finally{
    setBusy(false);
    remember();
  }
};
$('#undoCompose').onclick=()=>{
  if(!undo||busy)return;
  for(const x of undo){
    const w=bridge.app.graph.getNodeById(x.id)?.widgets?.find(w=>w.name===x.name);
    if(w)w.value=x.value;
  }
  if(undoSettings){
    $('#outfitFeatures').value=undoSettings.outfit;
    if(undoSettings.character!==undefined)$('#characterFeatures').value=undoSettings.character;
    if(undoSettings.other!==undefined)$('#otherFeatures').value=undoSettings.other;
    suppressedPromptTags=[...(undoSettings.suppressed||[])];
    appliedSettingGroups=undoSettings.applied;
  }
  undo=null;
  undoSettings=null;
  render();
  remember();
  setBusy(false);
  $('#composeStatus').textContent='已撤销本次整理，恢复整理前的提示词。';
};
$('#run').onclick=run;
$('#nativeToggle').onclick=()=>{
  document.body.classList.toggle('native');
  const show=document.body.classList.contains('native');
  $('#nativeToggle').textContent=show?'返回简洁工作台':'节点编辑器 ↗';
  if(!show){
    render();
    remember();
  }
};
$('#reset').onclick=async()=>{
  if(!current||busy||!await ask('还原为已保存的工作流参数？当前工作流的未保存修改将被清除。'))return;
  try{
    switching=true;
    await loadGraph(structuredClone(workflows.find(w=>w.name===current).workflow));
    delete drafts[current];
    undo=null;
    render();
    message('已还原为已保存的参数。');
  }catch(e){
    message(e.message,true);
  }finally{
    switching=false;
    remember();
    setBusy(false);
  }
};
$('#save').onclick=async()=>{
  if(!current||busy)return;
  try{
    remember();
    const old=current,name=await ask('同名保存会保留一份备份；输入新名称可以另存。',current,'保存工作流');
    if(!name)return;
    const graph=bridge.app.graph.serialize();
    graph.extra={...graph.extra,xiaoman_studio:structuredClone(notes[old])};
    const d=await request('/studio/save',{name,workflow:graph});
    current=d.name;
    notes[current]={...notes[old]};
    localStorage.setItem('studio-last',current);
    workflows=await request('/studio/workflows');
    $('#workflowName').textContent=current.replace(/\.json$/,'');
    remember();
    list();
    message('已保存：'+current);
  }catch(e){
    message(e.message,true);
  }
};
$('#trash').onclick=async()=>{
  try{
    await renderTrash();
    $('#trashDialog').showModal();
  }catch(e){
    message(e.message,true);
  }
};
$('#closeTrash').onclick=()=>$('#trashDialog').close();
$('#import').onclick=()=>$('#importFile').click();
$('#importFile').onchange=async e=>{
  try{
    if(!e.target.files.length)return;
    const file=e.target.files[0],wf=JSON.parse(await file.text());
    if(!Array.isArray(wf.nodes))throw Error('请导入节点编辑器保存的工作流 JSON。');
    if(workflows.some(w=>w.name===file.name))throw Error('已有同名工作流，请先给导入文件改名。');
    await request('/studio/save',{name:file.name,workflow:wf});
    workflows=await request('/studio/workflows');
    await load(workflows.find(w=>w.name===file.name));
  }catch(e){
    message(e.message,true);
  }finally{
    $('#importFile').value='';
  }
};
$('#applyDirectory').onclick=()=>setDirectory($('#outputDirectory').value).catch(e=>message(e.message,true));
$('#defaultDirectory').onclick=()=>setDirectory(settings.directories.default).catch(e=>message(e.message,true));
$('#pickDirectory').onclick=async()=>{
  try{
    const d=await request('/studio/pick-directory',{});
    if(d.path){
      $('#outputDirectory').value=d.path;
      $('#directoryStatus').textContent='已选中目录，点击应用或开始生成后生效。';
    }
  }catch(e){
    message(e.message,true);
  }
};
$('#stop').onclick=async()=>{
  if(cancelling)return;
  cancelling=true;
  $('#stop').disabled=true;
  $('#run').disabled=true;
  try{
    if(submitInFlight)await submitInFlight.catch(()=>{});
    bridge?.stopAutoQueue?.();
    const d=await request('/studio/cancel',{});
    message('已清空 '+d.cancelled_pending+' 个排队任务。'+(d.interrupting?'正在结束当前计算…':'没有正在运行的任务。'));
    $('#status').textContent=d.interrupting?'正在取消任务…':'已取消 · 队列空闲';
    const started=Date.now();
    while(Date.now()-started<30000){
      const q=await request('/studio/queue');
      if(!q.running.length&&!q.pending.length){
        $('#status').textContent='已取消 · 队列空闲';
        $('#progress').style.width='0%';
        message('已取消当前与全部排队任务。再次开始只会提交新任务。');
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,350));
    }
  }catch(e){
    message(e.message,true);
  }finally{
    cancelling=false;
    $('#stop').disabled=false;
    $('#run').disabled=busy||!current;
  }
};
window.addEventListener('message',e=>{
  if(e.origin!==location.origin||e.source!==$('#native').contentWindow)return;
  const{studioEvent:name,detail:d}=e.data||{};
  if(name==='execution_success'){
    $('#status').textContent='完成 · 可以继续创作';
    $('#progress').style.width='100%';
    historySoon();
  }
  if(name==='execution_interrupted'){
    $('#status').textContent='任务已停止';
    message('当前绘图任务已停止。');
  }
  if(name==='progress'&&!cancelling){
    $('#progress').style.width=100*d.value/d.max+'%';
    $('#status').textContent=`正在采样 ${d.value} / ${d.max}`;
  }
  if(name==='executing'&&d?.node)$('#status').textContent='正在处理节点 #'+d.node;
  if(name==='executing'&&d?.node===null){
    $('#status').textContent='完成 · 可以继续创作';
    $('#progress').style.width='100%';
    historySoon();
  }
  if(name==='executed'){
    for(const im of [...(d.output?.studio_images||[]),...(d.output?.images||[])])view(im);
    historySoon();
  }
  if(name==='execution_error'){
    $('#status').textContent='生成遇到错误';
    message(d.exception_message||JSON.stringify(d),true);
  }
  if(name==='status'&&d?.status){
    const n=d.status.exec_info.queue_remaining;
    $('#status').textContent=n?'生成队列 · '+n+' 个任务':'就绪 · 队列空闲';
  }
});
async function init(){
  initLayout();
  try{
    [workflows,settings,translationLexicon,promptGroupRules,promptRuleCatalog,translationConfig]=await Promise.all([request('/studio/workflows'),request('/studio/settings'),request('/studio/translation-lexicon'),request('/studio/prompt-group-rules'),request('/studio/prompt-rules'),request('/studio/translation-config')]);
    applySettings(settings);
    const started=Date.now();
    while(!$('#native').contentWindow.studioBridge?.ready){
      if(Date.now()-started>120000)throw Error('节点编辑器启动超时，请刷新页面重试。');
      await new Promise(r=>setTimeout(r,300));
    }
    bridge=$('#native').contentWindow.studioBridge;
    const wf=workflows.find(w=>w.name===localStorage.getItem('studio-last'))||workflows.find(w=>w.name.includes('快速开始'))||workflows[0];
    if(wf)await load(wf);
    else{
      list();
      $('#workflowName').textContent='请导入工作流或从回收区恢复';
    }
    await history();
    await syncIdleStatus();
    $('#loading').classList.add('hidden');
    if(!stored('studio-guide-seen-v1',false))openUsageGuide();
  }catch(e){
    $('#loading').textContent=e.message;
  }
}
window.addEventListener('beforeunload',remember);
setInterval(remember,15000);
init();
async function syncIdleStatus(){
  if(document.hidden)return;
  try{
    const queue=await request('/studio/queue');
    if(!queue.running.length&&!queue.pending.length){
      $('#status').textContent='就绪 · 队列空闲';
      $('#progress').style.width='0%';
    }
  }catch{}
}
setInterval(syncIdleStatus,2000);

function splitTags(text){
  return text.split(/[,，](?![^()]*\))/).map(tag=>tag.trim()).filter(Boolean);
}
function plainTag(tag){
  return tag.replace(/^\(/,'').replace(/:[+-]?(?:\d*\.?\d+)\)$/,'').trim().toLowerCase();
}
function originalCharacter(workflow){
  const node=workflow?.workflow.nodes.find(n=>/CLIPTextEncode/.test(n.type)&&!(/negative|负面|反向/i.test(n.title||'')||/^worst quality|^low quality/i.test(n.widgets_values?.[0]||'')));
  const text=String(node?.widgets_values?.[0]||'');
  return splitTags(text).filter(tag=>/\b(?:\d+girls?|\d+boys?|solo|female|male|hair|bangs|eyes?|ears?|tail|horns?|halo|choker|ribbon|bow|hairpin|hairclip|earrings|freckles|skin|breasts|dress|sweater|shirt|skirt|sleeves?|shawl|heels?|stockings?|uniform|shoes?|tie|coat|jacket|hat|gloves|boots|socks|cravat|braid|pigtail|ponytail)\b/i.test(tag)).join(', ');
}
const shortcutNames={styles:'画风标签',actions:'动作标签',scenes:'场景标签'};
let editingTagGroup='styles',selectedQuickTags={actions:[],scenes:[]},quickInserted={actions:{},scenes:{}};
function shortcutSelection(group){
  return group==='styles'?selectedStyles:selectedQuickTags[group];
}
function setShortcutSelection(group,ids){
  if(group==='styles')selectedStyles=ids;
  else selectedQuickTags[group]=ids;
}
function shortcutInsertions(group){
  return group==='styles'?styleInserted:quickInserted[group];
}
function activeTagText(group){
  return (settings[group]||[]).filter(tag=>shortcutSelection(group).includes(tag.id)).map(tag=>tag.prompt).join(', ');
}
function activeStyleText(){
  return effectiveTags(activeTagText('styles'));
}
function activeQuickText(){
  return effectiveTags(['actions','scenes'].map(activeTagText).filter(Boolean).join(', '));
}
function toggleShortcut(group,item){
  const positive=fieldBindings.find(binding=>!binding.negative),negative=fieldBindings.find(binding=>binding.negative);
  if(!positive)return;
  let tags=splitTags(positive.widget.value);
  const selected=shortcutSelection(group),inserted=shortcutInsertions(group);
  if(selected.includes(item.id)){
    setShortcutSelection(group,selected.filter(id=>id!==item.id));
    const stillProtected=splitTags(Object.keys(shortcutNames).map(activeTagText).join(', ')).map(plainTag),entry=inserted[item.id]||{};
    const added=(Array.isArray(entry)?entry:entry.added||[]).map(tag=>tag.toLowerCase());
    tags=tags.filter(tag=>!added.includes(tag.toLowerCase())||stillProtected.includes(plainTag(tag)));
    delete inserted[item.id];
    if(negative&&!Array.isArray(entry)){
      const restored=splitTags(negative.widget.value);
      for(const tag of entry.removedNegative||[])if(!stillProtected.includes(plainTag(tag))&&!restored.includes(tag))restored.push(tag);
      negative.widget.value=restored.join(', ');
    }
  }else{
    const inherited=Object.keys(shortcutNames).flatMap(key=>Object.values(shortcutInsertions(key)).flatMap(entry=>Array.isArray(entry)?entry:entry.added||[])).map(tag=>tag.toLowerCase());
    setShortcutSelection(group,[...selected,item.id]);
    const added=[];
    for(const tag of splitTags(item.prompt)){
      if(!tags.some(old=>old.toLowerCase()===tag.toLowerCase())){
        tags.push(tag);
        added.push(tag);
      }else if(inherited.includes(tag.toLowerCase()))added.push(tag);
    }
    const positiveTags=splitTags(item.prompt).map(plainTag),removedNegative=[];
    if(negative)negative.widget.value=splitTags(negative.widget.value).filter(tag=>{
      if(positiveTags.includes(plainTag(tag))){
        removedNegative.push(tag);
        return false;
      }
      return true;
    }).join(', ');
    inserted[item.id]={added,removedNegative};
  }
  positive.widget.value=tags.join(', ');
  render();
  remember();
}
function renderStyleChips(){
  const target=$('#prompts');
  if(!target)return;
  const toolbars=el('div','shortcut-toolbars');
  for(const group of Object.keys(shortcutNames)){
    const toolbar=el('div','style-toolbar tag-toolbar'),heading=el('div','style-heading'),manage=el('button','text-button','管理 / 自定义');
    toolbar.dataset.tagGroup=group;
    heading.append(el('span','',shortcutNames[group]+' · 点击插入，再次点击撤销'),manage);
    manage.setAttribute('aria-label','管理'+shortcutNames[group]);
    manage.onclick=()=>{
      editingTagGroup=group;
      editingStyle=null;
      $('#styleDialog h2').textContent='我的'+shortcutNames[group];
      $('#styleDialog label[for="stylePrompt"]').textContent={styles:'画风提示词',actions:'动作提示词',scenes:'场景提示词'}[group];
      $('#styleName').value='';
      $('#stylePrompt').value='';
      $('#stylePrompt').placeholder=group==='actions'?'例如 standing, hands on hips':group==='scenes'?'例如 bedroom, morning sunlight':'例如 flat color, clean lineart';
      $('#styleMessage').textContent='选中的标签在千问整理时保留。';
      renderStyleEditor();
      $('#styleDialog').showModal();
    };
    const chips=el('div','style-chips');
    for(const item of settings[group]||[]){
      const button=el('button','style-chip'+(shortcutSelection(group).includes(item.id)?' selected':''),item.name);
      button.title=item.prompt;
      button.setAttribute('aria-pressed',String(shortcutSelection(group).includes(item.id)));
      button.onclick=()=>toggleShortcut(group,item);
      chips.append(button);
    }
    toolbar.append(heading,chips);
    toolbars.append(toolbar);
  }
  target.insertBefore(toolbars,target.children[1]||null);
}
function renderStyleEditor(){
  $('#styleList').replaceChildren();
  const group=editingTagGroup;
  for(const item of settings[group]||[]){
    const row=el('div','style-entry'),edit=el('button','','编辑'),remove=el('button','','删除');
    edit.onclick=()=>{
      editingStyle=item.id;
      $('#styleName').value=item.name;
      $('#stylePrompt').value=item.prompt;
      $('#styleMessage').textContent='正在编辑：'+item.name;
    };
    remove.onclick=async()=>{
      try{
        const result=await request('/studio/settings',{[group]:settings[group].filter(tag=>tag.id!==item.id)});
        if(shortcutSelection(group).includes(item.id))toggleShortcut(group,item);
        settings=result;
        setShortcutSelection(group,shortcutSelection(group).filter(id=>id!==item.id));
        delete shortcutInsertions(group)[item.id];
        if(editingStyle===item.id){
          editingStyle=null;
          $('#styleName').value='';
          $('#stylePrompt').value='';
        }
        renderStyleEditor();
        render();
        remember();
        $('#styleMessage').textContent='标签已删除。';
      }catch(error){
        $('#styleMessage').textContent=error.message;
      }
    };
    const label=el('span','',item.name);
    label.title=item.prompt;
    row.append(label,edit,remove);
    $('#styleList').append(row);
  }
}
$('#saveStyle').onclick=async()=>{
  const name=$('#styleName').value.trim(),prompt=$('#stylePrompt').value.trim(),group=editingTagGroup;
  if(!name||!prompt){
    $('#styleMessage').textContent='请填写标签名称和提示词。';
    return;
  }
  const item={id:editingStyle||crypto.randomUUID(),name,prompt},old=(settings[group]||[]).find(tag=>tag.id===item.id),selected=shortcutSelection(group).includes(item.id),tags=(settings[group]||[]).filter(tag=>tag.id!==item.id);
  tags.push(item);
  for(const id of ['#saveStyle','#closeStyle','#newStyle'])$(id).disabled=true;
  try{
    const result=await request('/studio/settings',{[group]:tags});
    if(selected&&old)toggleShortcut(group,old);
    settings=result;
    if(selected)toggleShortcut(group,item);
    editingStyle=item.id;
    renderStyleEditor();
    render();
    remember();
    $('#styleMessage').textContent='标签已保存，点击即可快捷输入。';
  }catch(error){
    $('#styleMessage').textContent=error.message;
  }finally{
    for(const id of ['#saveStyle','#closeStyle','#newStyle'])$(id).disabled=false;
  }
};
$('#newStyle').onclick=()=>{
  editingStyle=null;
  $('#styleName').value='';
  $('#stylePrompt').value='';
  $('#styleMessage').textContent='填写一个新标签。';
};
$('#closeStyle').onclick=()=>$('#styleDialog').close();

let promptGroupRules={},appliedSettingGroups={character:'',outfit:'',other:''},undoSettings=null;
const settingFields={character:'characterFeatures',outfit:'outfitFeatures',other:'otherFeatures'};
function settingGroups(text,legacy=false){
  const groups={character:[],outfit:[],other:[]};
  for(const tag of splitTags(text)){
    const value=plainTag(tag);
    if(new RegExp(promptGroupRules.outfit,'i').test(value))groups.outfit.push(tag);
    else if(new RegExp(promptGroupRules.character,'i').test(value))groups.character.push(tag);
    else if(legacy||new RegExp(promptGroupRules.accessory,'i').test(value))groups.other.push(tag);
  }
  return Object.fromEntries(Object.entries(groups).map(([key,values])=>[key,values.join(', ')]));
}
function loadCharacterSettings(meta,wf){
  if(meta.character_settings_version===3){
    $('#characterFeatures').value=meta.character??'';
    $('#outfitFeatures').value=meta.outfit??'';
    $('#otherFeatures').value=meta.other_features??'';
    $('#lockCharacter').checked=meta.lockCharacter!==false;
    $('#lockOutfit').checked=meta.lockOutfit===true;
    $('#lockOther').checked=meta.lockOther!==false;
  }else{
    if(!localStorage.getItem('studio-notes-before-settings-v3'))localStorage.setItem('studio-notes-before-settings-v3',JSON.stringify(notes));
    const legacy=settingGroups(meta.character??originalCharacter(wf),true),positive=bridge.app.graph._nodes.find(node=>/CLIPTextEncode/.test(node.type)&&!isNegative(node)),actual=settingGroups(String(positive?.widgets?.find(widget=>widget.name==='text')?.value||''));
    $('#characterFeatures').value=legacy.character;
    $('#outfitFeatures').value=actual.outfit;
    $('#otherFeatures').value=legacy.other;
    $('#lockCharacter').checked=meta.lockCharacter!==false;
    $('#lockOutfit').checked=false;
    $('#lockOther').checked=meta.lockCharacter!==false;
  }
  appliedSettingGroups=Object.fromEntries(Object.entries(settingFields).map(([group,id])=>[group,$('#'+id).value]));
}
function applySettingField(group){
  const field=$('#'+settingFields[group]),positive=fieldBindings.find(binding=>!binding.negative);
  if(positive){
    const previous=splitTags(appliedSettingGroups[group]).map(plainTag),others=Object.entries(settingFields).filter(([key])=>key!==group).flatMap(([,id])=>splitTags($('#'+id).value).map(plainTag));
    const tags=splitTags(positive.input.value).filter(tag=>!previous.includes(plainTag(tag))||others.includes(plainTag(tag)));
    for(const tag of splitTags(field.value))if(!tags.some(old=>old.toLowerCase()===tag.toLowerCase()))tags.push(tag);
    const text=tags.join(', ');
    positive.input.value=text;
    update(positive.node,positive.widget,text);
    scheduleTranslation(positive);
  }
  appliedSettingGroups[group]=field.value;
  persistNotes();
  remember();
}
function syncOutfitFromPositive(){
  const positive=fieldBindings.find(binding=>!binding.negative);
  if(!positive||$('#lockOutfit').checked)return;
  const outfit=settingGroups(positive.input.value).outfit;
  $('#outfitFeatures').value=outfit;
  appliedSettingGroups.outfit=outfit;
  persistNotes();
}
function readSettingGroup(group){
  const positive=fieldBindings.find(binding=>!binding.negative);
  if(!positive)return;
  const value=settingGroups(positive.input.value)[group];
  $('#'+settingFields[group]).value=value;
  appliedSettingGroups[group]=value;
  persistNotes();
}
async function translateSettingGroup(group){
  if(busy)return;
  setBusy(true);
  try{
    const field=$('#'+settingFields[group]),result=await request('/studio/translate',{text:field.value,direction:'zh-en',protected:triggerWords()});
    field.value=result.text;
    applySettingField(group);
    message('已翻译并应用到正面提示词。');
  }
  catch(error){
    message(error.message,true);
  }finally{
    setBusy(false);
    remember();
  }
}
for(const[group,id]of Object.entries(settingFields))$('#'+id).oninput=()=>applySettingField(group);
for(const id of ['lockCharacter','lockOutfit','lockOther'])$('#'+id).onchange=persistNotes;
$('#readCharacter').onclick=()=>readSettingGroup('character');
$('#readOutfit').onclick=()=>readSettingGroup('outfit');
$('#readOther').onclick=()=>readSettingGroup('other');
$('#translateCharacter').onclick=()=>translateSettingGroup('character');
$('#translateOutfit').onclick=()=>translateSettingGroup('outfit');
$('#translateOther').onclick=()=>translateSettingGroup('other');
$('#clearOutfit').onclick=()=>{
  $('#outfitFeatures').value='';
  $('#lockOutfit').checked=false;
  applySettingField('outfit');
};

function setComposeProgress(stage,text){
  const bar=$('#composeProgress'),fill=$('#composeProgressFill');
  bar.classList.toggle('working',stage==='loading'||stage==='generating');
  bar.classList.toggle('error',stage==='error');
  $('#composeStatus').textContent=text;
  if(stage==='done'){
    fill.style.width='100%';
    bar.setAttribute('aria-valuenow','100');
  }
  else if(stage==='error'){
    fill.style.width='100%';
    bar.removeAttribute('aria-valuenow');
  }
  else{
    fill.style.width=stage==='loading'?'35%':'70%';
    bar.removeAttribute('aria-valuenow');
  }
  bar.setAttribute('aria-valuetext',text);
}
async function streamCompose(data){
  setComposeProgress('loading','阶段 1 / 3：载入模型并读取描述…');
  const response=await fetch('/studio/compose-stream',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  if(!response.ok){
    const result=await response.json();
    throw Error(result.error||'本地整理未启动。');
  }
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='',result;
  const event=line=>{
    if(!line.trim())return;
    const update=JSON.parse(line);
    if(update.type==='stage')setComposeProgress('loading','阶段 1 / 3：'+update.message);
    if(update.type==='progress')setComposeProgress('generating',`阶段 2 / 3：正在整理提示词 · 已输出 ${update.characters} 字符 · ${update.elapsed} 秒`);
    if(update.type==='error')throw Error(update.error);
    if(update.type==='result'){
      result=update.result;
      setComposeProgress('generating','阶段 3 / 3：核对并合并角色特征、触发词及快捷标签…');
    }
  };
  while(true){
    const chunk=await reader.read();
    if(chunk.done)break;
    buffer+=decoder.decode(chunk.value,{stream:true});
    const lines=buffer.split('\n');
    buffer=lines.pop();
    for(const line of lines)event(line);
  }
  if(buffer.trim())event(buffer);
  if(!result)throw Error('整理连接中断，请重试。');
  return result;
}

function saveFolds(){
  localStorage.setItem('studio-folds-v4',JSON.stringify(folds));
}
function updateRightFolds(){
  $('#result').dataset.previewClosed=String(!$('#previewPanel')?.open);
  $('#result').dataset.historyClosed=String(!$('#historyPanel')?.open);
  const panels=[...document.querySelectorAll('.layout details')];
  $('#toggleFolds').textContent=panels.some(panel=>panel.open)?'折叠全部':'展开全部';
}
function wrapBoard(element,key,label,defaultOpen=true,node=false){
  if(!element)return null;
  if(element.tagName==='DETAILS'&&element.dataset.foldKey){
    return element;
  }
  let details=element,summary;
  if(element.tagName==='DETAILS'){
    summary=element.querySelector(':scope > summary');
  }else{
    details=el('details',element.className);
    details.id=element.id;
    for(const[name,value]of Object.entries(element.dataset))details.dataset[name]=value;
    const heading=element.querySelector(':scope > h2, :scope > .section-heading h2, :scope > .node-title');
    summary=el('summary',node?'node-summary':'board-summary',heading?.textContent||label);
    if(heading){
      const parent=heading.parentElement;
      heading.remove();
      if(parent!==element&&parent.classList.contains('section-heading')){
        summary.append(...parent.childNodes);
        parent.remove();
      }
    }
    details.append(summary);
    element.replaceWith(details);
    const body=el('div',node?'node-content':'section-body');
    body.append(...element.childNodes);
    details.append(body);
  }
  if(!details.querySelector(':scope > .section-body, :scope > .node-content')){
    const body=el('div','section-body');
    for(const child of [...details.childNodes])if(child!==summary)body.append(child);
    details.append(body);
  }
  details.dataset.foldKey=key;
  details.open=folds[key]===undefined?defaultOpen:!folds[key];
  details.ontoggle=()=>{
    folds[key]=!details.open;
    saveFolds();
    updateRightFolds();
  };
  if(node&&/LoraLoader/.test(details.dataset.nodeType||'')){
    const button=el('button','node-delete danger','移除');
    button.setAttribute('aria-label','删除 LoRA #'+details.dataset.nodeId);
    button.onclick=event=>{
      event.preventDefault();
      event.stopPropagation();
      removeLora(details.dataset.nodeId).catch(error=>message(error.message,true));
    };
    summary.append(button);
  }
  return details;
}
function applyCollapsibles(){
  for(const node of [...document.querySelectorAll('#fields .node, #saveFields .node')])wrapBoard(node,current+':node:'+node.dataset.nodeId,'参数',true,true);
  for(const[id,label,open]of [['ideaCard','描述想法',true],['prompts','提示词',true],['model','模型与 LoRA',true],['basic','生成参数',true],['other','更多参数',false],['storageCard','图片保存位置',false],['generateCard','生成操作',true],['previewPanel','作品预览',true],['historyPanel','最近生成',true]])wrapBoard($('#'+id),'board:'+id,label,open);
  wrapBoard($('.character-lock'),'board:character-lock','角色、服装与配饰',false);
  for(const panel of document.querySelectorAll('.setting-group'))wrapBoard(panel,'board:setting-'+panel.dataset.settingGroup,'设定',panel.hasAttribute('open'));
  for(const toolbar of document.querySelectorAll('.tag-toolbar'))wrapBoard(toolbar,toolbar.dataset.tagGroup==='styles'?'board:style-toolbar':'board:tag-'+toolbar.dataset.tagGroup,shortcutNames[toolbar.dataset.tagGroup]);
  if(!$('#workflowBoard')){
    const aside=$('#sidebar'),heading=aside.querySelector('.aside-title'),details=el('details','sidebar-board'),summary=el('summary','board-summary');
    details.id='workflowBoard';
    summary.append(...heading.childNodes);
    heading.remove();
    const body=el('div','section-body');
    body.append(...aside.childNodes);
    details.append(summary,body);
    aside.append(details);
    wrapBoard(details,'board:workflowBoard','我的工作流');
  }
  updateRightFolds();
}
$('#toggleFolds').onclick=()=>{
  const panels=[...document.querySelectorAll('.layout details')],open=!panels.some(panel=>panel.open);
  for(const panel of panels){
    panel.open=open;
    folds[panel.dataset.foldKey]=!open;
  }
  saveFolds();
  updateRightFolds();
};
async function removeLora(id){
  if(busy)return;
  const graph=bridge.app.graph,node=graph.getNodeById(Number(id))||graph.getNodeById(id);
  if(!node)return;
  const upstream={};
  for(const input of node.inputs||[]){
    const link=graph.links[input.link];
    if(link)upstream[input.type]={id:link.origin_id,slot:link.origin_slot};
  }
  const links=Object.values(graph.links).filter(link=>link.origin_id===node.id).map(link=>({...link}));
  graph.beforeChange?.();
  for(const link of links){
    const input=upstream[link.type];
    if(input)graph.getNodeById(input.id).connect(input.slot,graph.getNodeById(link.target_id),link.target_slot);
  }
  graph.remove(node);
  graph.afterChange?.();
  render();
  remember();
  message('LoRA 已移除，已自动接回上游模型。');
}
async function deleteImage(image){
  const record=await request('/studio/image-delete',{image});
  if(selectedImage===imageURL(image)){
    selectedImage=null;
    $('#preview').replaceChildren(el('div','empty','图片已移入回收区'));
    $('#imageActions').replaceChildren();
  }
  await history();
  message('图片已移入回收区。');
  const undoButton=el('button','text-button','撤销删除');
  undoButton.onclick=async()=>{
    try{
      const result=await request('/studio/image-restore',{id:record.id});
      await history();
      view(result.image);
      message('图片已恢复。');
    }catch(error){
      message(error.message,true);
    }
  };
  $('#message').append(' ',undoButton);
}
async function renderImageTrash(){
  const entries=await request('/studio/image-trash');
  $('#imageTrashList').replaceChildren();
  if(!entries.length)$('#imageTrashList').append(el('p','note','图片回收区是空的。'));
  for(const record of entries){
    const row=el('div','trash-row'),restore=el('button','','恢复');
    row.append(el('span','',record.image.filename),restore);
    restore.onclick=async()=>{
      try{
        const result=await request('/studio/image-restore',{id:record.id});
        await renderImageTrash();
        await history();
        view(result.image);
        message('图片已恢复到原位置。');
      }catch(error){
        row.append(el('span','error',error.message));
      }
    };
    $('#imageTrashList').append(row);
  }
}
$('#openImageTrash').onclick=async event=>{
  event.preventDefault();
  event.stopPropagation();
  try{
    await renderImageTrash();
    $('#imageTrashDialog').showModal();
  }catch(error){
    message(error.message,true);
  }
};
$('#closeImageTrash').onclick=()=>$('#imageTrashDialog').close();

let onlineLoraController=null,onlineLoraParams=null,onlineLoraCursors=[''],onlineLoraPage=0,onlineLoraNext='';
function openLoraSearch(){
  const checkpoints=(bridge?.app.graph._nodes||[]).filter(node=>/CheckpointLoader/.test(node.type)).map(node=>node.widgets?.find(widget=>widget.name==='ckpt_name')?.value).filter(Boolean);
  $('#loraSearchContext').textContent='当前本地基础模型：'+(checkpoints.join('、')||'尚未选择')+'。请核对搜索结果的基础模型与版本；同属 SDXL 的不同分支也需要查看作者说明。';
  $('#loraSearchDialog').showModal();
  $('#loraSearchQuery').focus();
}
function updateOnlineLoraPages(){
  $('#loraSearchPrevious').disabled=!!onlineLoraController||onlineLoraPage===0;
  $('#loraSearchNext').disabled=!!onlineLoraController||!onlineLoraNext;
  $('#loraSearchPage').textContent='第 '+(onlineLoraPage+1)+' 页';
}
function searchCompatibilityNotice(base){
  const models=[...new Set((bridge?.app.graph._nodes||[]).filter(n=>n.mode!==2&&n.mode!==4).flatMap(n=>(n.widgets||[]).filter(w=>w.name==='ckpt_name').map(w=>String(w.value))))];
  const checks=(models.length?models:['未识别到基础模型']).map(model=>({model,...assessCompatibility(model,base)}));
  const box=el('div','compatibility-notice'+(checks.some(i=>i.level==='risk')?' has-risk':''));
  box.setAttribute('aria-live','polite');
  box.append(el('b','',checks.some(i=>i.level==='risk')?'⚠ 与当前基础模型存在兼容风险':checks.some(i=>i.level==='unknown')?'ⓘ 兼容性未确认':'✓ 训练体系标签一致'));
  box.append(el('p','','此版本 LoRA 底模：'+(base||'未标注')));
  for(const i of checks)box.append(el('p','',i.model+'：'+i.reason));
  box.append(el('p','note','更换版本后会重新检查。只导入文字标签不会加载此 LoRA，无需匹配它的底模。'));
  return box;
}
function showOnlineLoraResults(items){
  const root=$('#loraSearchResults');
  root.replaceChildren();
  if(!items.length){
    root.append(el('p','note','没有找到匹配的 LoRA。可缩短关键词、改用英文名，或切换搜索来源。'));
    return;
  }
  const copy=async(text,label)=>{
    try{
      await navigator.clipboard.writeText(text);
      $('#loraSearchStatus').textContent=label+'已复制。';
    }catch{$('#loraSearchStatus').textContent='复制未完成，可直接选中文字复制。';}
  };
  for(const[itemIndex,item]of items.entries()){
    const card=el('article','online-lora-card'),heading=el('h3','',item.name),meta=el('p','online-meta','作者：'+item.author+' · 下载 '+new Intl.NumberFormat('zh-CN').format(Number(item.downloads)||0));
    card.append(heading,meta);
    const tagHeading=el('div','online-tag-heading'),tagTitle=el('b','','Tags · 模型标签'),copyTags=el('button','text-button','复制 Tags');
    copyTags.disabled=!item.tags.length;
    copyTags.onclick=()=>copy(item.tags.join(', '),'Tags');
    tagHeading.append(tagTitle,copyTags);
    card.append(tagHeading);
    const tags=el('div','online-tag-list');
    for(const tag of item.tags)tags.append(el('span','online-tag',tag));
    if(!item.tags.length)tags.append(el('span','note','作者未填写标签。'));
    card.append(tags);
    const versionLabel=el('label','','版本 / 基础模型'),versionSelect=el('select');
    versionSelect.id='online-lora-version-'+itemIndex;
    versionLabel.htmlFor=versionSelect.id;
    const versions=item.versions.length?item.versions:[{name:'查看模型页',base:'未标注',triggers:[],files:[],url:item.url}];
    versions.forEach((version,index)=>{
      const option=el('option','',version.name+' · '+version.base);
      option.value=String(index);
      versionSelect.append(option);
    });
    const matching=versions.findIndex(version=>version.base===onlineLoraParams.base);
    versionSelect.value=String(matching>=0?matching:0);
    const versionBody=el('div','online-version-body');
    card.append(versionLabel,versionSelect,versionBody);
    const showVersion=()=>{
      const version=versions[Number(versionSelect.value)],words=version.triggers||[];
      versionBody.replaceChildren();
      versionBody.append(searchCompatibilityNotice(version.base));
      const preview=el('div','online-reference-images');
      for(const[imageIndex,reference]of (version.images||[]).slice(0,2).entries()){
        const link=el('a','online-reference'),picture=el('img'),caption=el('span','','参考图 '+(imageIndex+1));
        link.href=reference.original||reference.url;
        link.target='_blank';
        link.rel='noopener noreferrer';
        picture.src=reference.url;
        picture.alt=item.name+' · 参考图 '+(imageIndex+1);
        picture.loading='lazy';
        picture.decoding='async';
        picture.referrerPolicy='no-referrer';
        picture.onerror=()=>{
          picture.remove();
          caption.textContent='参考图暂不可用 · 查看原图';
        };
        link.append(picture,caption);
        preview.append(link);
      }
      if(!preview.childNodes.length)preview.append(el('p','note','作者暂未提供可直接展示的参考图，可打开模型页查看。'));
      versionBody.append(preview);

      versionBody.append(el('b','online-trigger-heading','触发词 · 绘图提示词'));
      const triggers=el('div','online-triggers',words.length?words.join(', '):'平台未提供结构化触发词，请查看作者的模型说明。');
      versionBody.append(triggers);
      if(version.files?.length)versionBody.append(el('p','online-files',version.files.map(file=>file.name+(file.size_mb===null?'':' · '+file.size_mb+' MB')).join('\n')));
      const actions=el('div','actions wrap'),copyWords=el('button','','复制触发词'),useWords=el('button','','加入额外保留词'),link=el('a','online-model-link','模型详情 / 下载页 ↗');
      copyWords.disabled=!words.length;
      copyWords.onclick=()=>copy(words.join(', '),'触发词');
      useWords.disabled=!words.length||!current;
      useWords.onclick=()=>{
        const existing=$('#protected').value.split(/[,，;；\n]/).map(word=>word.trim()).filter(Boolean);
        $('#protected').value=[...new Set([...existing,...words])].join(', ');
        persistNotes();
        showTriggers();
        $('#loraSearchStatus').textContent='触发词已加入当前工作流的额外保留词。下载并选择对应 LoRA 文件后使用。';
      };
      const downloadable=(version.files||[]).filter(file=>file.download_key);
      if(downloadable.length){
        const fileSelect=el('select'),fileLabel=el('label','','下载文件'),download=el('button','primary','下载并接入当前工作流'),status=el('p','note','下载后自动连接模型与 CLIP，并保留该版本触发词。');
        fileSelect.id='download-file-'+itemIndex;
        fileLabel.htmlFor=fileSelect.id;
        for(const [index,file]of downloadable.entries()){
          const option=el('option','',file.name);
          option.value=String(index);
          fileSelect.append(option);
        }
        download.onclick=()=>startLoraDownload(downloadable[Number(fileSelect.value)],version,status,download);
        versionBody.append(fileLabel,fileSelect,download,status);
      }else versionBody.append(el('p','note','该版本没有可直接下载的 safetensors 文件，请查看模型页。'));
      link.href=version.url||item.url;
      link.target='_blank';
      link.rel='noopener noreferrer';
      const textOnly=el('button','','只导入文字标签');
      textOnly.onclick=()=>openTextTags(item,version);
      actions.append(textOnly,copyWords,useWords,link);
      versionBody.append(actions);
    };
    versionSelect.onchange=showVersion;
    showVersion();
    root.append(card);
  }
}
async function searchOnlineLoras(params,cursor='',page=0){
  onlineLoraController?.abort();
  const controller=new AbortController();
  onlineLoraController=controller;
  let timedOut=false;
  const timeout=setTimeout(()=>{
    timedOut=true;
    controller.abort();
  },30000);
  $('#loraSearchSubmit').disabled=true;
  $('#loraSearchStatus').textContent='正在联网搜索 LoRA…';
  $('#loraSearchResults').setAttribute('aria-busy','true');
  updateOnlineLoraPages();
  try{
    const response=await fetch('/studio/lora-search?'+new URLSearchParams({...params,cursor}),{signal:controller.signal,cache:'no-store'}),result=await response.json();
    if(!response.ok)throw Error(result.error||'搜索未完成，请重试。');
    if(onlineLoraController!==controller)return;
    onlineLoraParams=params;
    onlineLoraPage=page;
    onlineLoraNext=result.next_cursor||'';
    showOnlineLoraResults(result.items);
    $('#loraSearchStatus').textContent='找到 '+result.items.length+' 项 · '+(params.source==='civitai'?'Civitai':'Hugging Face')+(result.cached?' · 本地搜索缓存':'');
    $('#loraSearchResults').scrollTop=0;
  }catch(error){
    if(onlineLoraController===controller){
      if(timedOut)$('#loraSearchStatus').textContent='搜索超时，请检查网络、重试或切换搜索来源。';
      else if(error.name!=='AbortError')$('#loraSearchStatus').textContent=error.message;
    }
  }
  finally{
    clearTimeout(timeout);
    if(onlineLoraController===controller){
      onlineLoraController=null;
      $('#loraSearchSubmit').disabled=false;
      $('#loraSearchResults').removeAttribute('aria-busy');
      updateOnlineLoraPages();
    }
  }
}
const authSearchButton=el('button','','平台授权');
authSearchButton.onclick=()=>openPlatformAuth();
$('#closeLoraSearch').before(authSearchButton);
$('#loraSearchForm').onsubmit=event=>{
  event.preventDefault();
  onlineLoraCursors=[''];
  onlineLoraPage=0;
  onlineLoraNext='';
  $('#loraSearchResults').replaceChildren();
  searchOnlineLoras({q:$('#loraSearchQuery').value.trim(),source:$('#loraSearchSource').value,base:$('#loraSearchBase').value,sort:$('#loraSearchSort').value});
};
$('#loraSearchSource').onchange=()=>{
  onlineLoraController?.abort();
  onlineLoraController=null;
  onlineLoraParams=null;
  onlineLoraCursors=[''];
  onlineLoraPage=0;
  onlineLoraNext='';
  $('#loraSearchSubmit').disabled=false;
  $('#loraSearchResults').replaceChildren();
  $('#loraSearchResults').removeAttribute('aria-busy');
  updateOnlineLoraPages();
  const hf=$('#loraSearchSource').value==='huggingface';
  $('#loraSearchBase').disabled=hf;
  if(hf)$('#loraSearchBase').value='';
  $('#loraSearchStatus').textContent=hf?'Hugging Face 按作者公开信息显示 Tags 和基础模型；可在模型页查看触发词。':'可按基础模型筛选 Civitai 的 LoRA。';
};
$('#loraSearchNext').onclick=()=>{
  if(!onlineLoraNext||!onlineLoraParams)return;
  onlineLoraCursors[onlineLoraPage+1]=onlineLoraNext;
  searchOnlineLoras(onlineLoraParams,onlineLoraNext,onlineLoraPage+1);
};
$('#loraSearchPrevious').onclick=()=>{
  if(onlineLoraPage>0)searchOnlineLoras(onlineLoraParams,onlineLoraCursors[onlineLoraPage-1],onlineLoraPage-1);
};
$('#closeLoraSearch').onclick=()=>$('#loraSearchDialog').close();
$('#loraSearchDialog').addEventListener('close',()=>onlineLoraController?.abort());

let localLoraCatalog=[];
async function refreshLoraCatalog(){
  const data=await request('/studio/loras');
  localLoraCatalog=data.files;
  const names=data.comfy_names||data.files.map(file=>file.comfy_name||file.name),canonical=new Map(names.map(name=>[loraKey(name),name]));
  for(const node of bridge?.app.graph._nodes||[])for(const widget of node.widgets||[])if(widget.name==='lora_name'){
    const value=canonical.get(loraKey(widget.value));
    if(value)widget.value=value;
    widget.options.values=[...new Set([...names,widget.value])];
    const input=document.getElementById('field-'+node.id+'-lora_name');
    if(input){
      input.replaceChildren();
      for(const name of widget.options.values){
        const option=el('option','',name);
        option.value=name;
        input.append(option);
      }
      input.value=widget.value;
    }
  }
  return data;
}
async function connectLocalLora(file,target=current){
  if(busy||switching)throw Error('请等待当前操作结束后接入 LoRA。');
  if(current!==target)throw Error('已切换工作流；请在本地 LoRA 中选择要接入的工作流。');
  const data=await refreshLoraCatalog(),entry=data.files.find(item=>item.name===file.name);
  if(!entry)throw Error('本地模型不存在，请刷新列表。');
  const graph=bridge.app.graph;
  const existing=graph._nodes.find(node=>/LoraLoader/.test(node.type)&&node.widgets?.some(widget=>widget.name==='lora_name'&&String(widget.value).replaceAll('\\','/')===entry.name));
  if(existing){
    message('这个 LoRA 已在当前工作流中。');
    return;
  }
  const lg=$('#native').contentWindow.LiteGraph,source=graph._nodes.filter(node=>node.type==='LoraLoader').at(-1)||graph._nodes.find(node=>node.type==='CheckpointLoaderSimple');
  if(!source||!lg)throw Error('此工作流需要在节点编辑器中指定模型连接。');
  const node=lg.createNode('LoraLoader');
  if(!node)throw Error('LoRA 节点尚未就绪，请稍后重试。');
  if(entry.triggers?.length&&loraTriggerKey(entry.name)===undefined){
    const words=entry.triggers.join(', ');
    settings=await request('/studio/settings',{triggers:{[entry.name]:words}});
  }
  const links=Object.values(graph.links).filter(link=>link.origin_id===source.id&&['MODEL','CLIP'].includes(link.type)).map(link=>({...link}));
  setDefaultLoraStrength(node);
  graph.beforeChange?.();
  graph.add(node);
  source.connect(0,node,0);
  source.connect(1,node,1);
  for(const link of links)node.connect(link.type==='MODEL'?0:1,graph.getNodeById(link.target_id),link.target_slot);
  node.widgets.find(widget=>widget.name==='lora_name').value=entry.comfy_name||entry.name;
  node.widgets.find(widget=>widget.name==='lora_name').options.values=data.comfy_names||data.files.map(file=>file.comfy_name||file.name);
  node.pos=[source.pos[0]+350,source.pos[1]];
  graph.afterChange?.();
  remember();
  render();
  message('已接入 '+entry.name+'，触发词已登记。请按作者建议调整强度，并核对基础模型兼容性。');
}
async function startLoraDownload(file,version,status,button){
  const target=current;
  button.disabled=true;
  let job;
  try{
    job=await request('/studio/lora-download',{key:file.download_key});
    const cancel=el('button','text-button','取消下载');
    cancel.onclick=()=>request('/studio/lora-cancel',{id:job.id}).catch(error=>message(error.message,true));
    status.after(cancel);
    try{
      while(true){
        status.textContent=job.state==='checking'?'下载完成，正在校验模型…':'下载中 · '+(job.received/1024**2).toFixed(1)+' MB'+(job.total?' / '+(job.total/1024**2).toFixed(1)+' MB':'');
        status.className='note lora-download-status';
        status.setAttribute('role','status');
        let progress=status.querySelector('progress');
        if(!progress){
          progress=el('progress');
          status.append(progress);
        }
        progress.max=job.total||1;
        if(job.total)progress.value=job.received;
        else progress.removeAttribute('value');
        if(job.state==='ready')break;
        if(['error','cancelled'].includes(job.state))throw Error(job.error||'下载已停止。');
        cancel.disabled=job.state==='checking';
        await new Promise(resolve=>setTimeout(resolve,800));
        job=await request('/studio/lora-download/'+job.id);
      }
    }finally{
      cancel.remove();
    }
    status.textContent='已下载：'+job.name;
    if(current===target&&!busy&&!switching)await connectLocalLora({name:job.name},target);
    else status.textContent+='；工作流已切换，请通过本地 LoRA 接入。';
  }catch(error){
    status.textContent=error.message;
    message(error.message,true);
  }
  finally{
    button.disabled=false;
  }
}
function ensureLoraLibraryDialog(){
  if($('#loraLibraryDialog'))return;
  const dialog=el('dialog');
  dialog.id='loraLibraryDialog';
  dialog.setAttribute('aria-label','本地 LoRA');
  const head=el('div','section-heading');
  head.append(el('h2','','本地 LoRA · 选择与管理'));
  const close=el('button','','关闭');
  close.onclick=()=>dialog.close();
  head.append(close);
  dialog.append(head);
  dialog.append(el('p','note','选择已有模型后可直接接入；删除文件会影响引用它的其他工作流，可从下方回收区恢复。'));
  const body=el('div');
  body.id='localLoraBody';
  dialog.append(body);
  document.body.append(dialog);
}
async function openLoraLibrary(){
  ensureLoraLibraryDialog();
  if(!$('#loraLibraryDialog').open)$('#loraLibraryDialog').showModal();
  await renderLoraLibrary();
}
async function renderLoraLibrary(selected=''){
  const root=$('#localLoraBody');
  root.textContent='正在读取本地模型…';
  try{
    const data=await refreshLoraCatalog();
    root.replaceChildren();
    const filterLabel=el('label','','按 LoRA 训练底模筛选'),filter=el('select');
    filter.id='localLoraBaseFilter';
    filterLabel.htmlFor=filter.id;
    for(const [value,text]of [['all','全部底模'],['current','匹配当前底模（按已知训练体系）'],['illustrious','Illustrious / NoobAI'],['pony','Pony'],['sdxl','SDXL Base'],['sd15','SD 1.5'],['flux','Flux'],['unknown','未标注 / 未识别']]){
      const o=el('option','',text);
      o.value=value;
      filter.append(o);
    }
    filter.value=stored('studio-local-lora-filter','all');
    const find=el('input');
    find.id='localLoraNameFilter';
    find.placeholder='搜索本地 LoRA 名称';
    find.setAttribute('aria-label','搜索本地 LoRA 名称');
    const count=el('p','note');
    root.append(filterLabel,filter,find,count);
    const label=el('label','','当前本地 LoRA'),select=el('select');
    select.id='localLoraSelect';
    label.htmlFor=select.id;
    root.append(label,select);
    for(const file of data.files){
      const option=el('option','',file.name+' · '+(file.bytes/1024**2).toFixed(1)+' MB');
      option.value=file.name;
      select.append(option);
    }
    if(data.files.some(file=>file.name===selected))select.value=selected;
    const preview=el('div','local-lora-preview'),actions=el('div','actions wrap'),connect=el('button','primary','接入当前工作流'),del=el('button','danger','删除模型文件'),reload=el('button','','刷新列表');
    root.append(preview,actions);
    actions.append(connect,del,reload);
    const upload=el('input');
    upload.type='file';
    upload.accept='image/png,image/jpeg,image/webp';
    upload.setAttribute('aria-label','设置 LoRA 参考图');
    root.append(el('label','','设置 / 更换本地参考图'),upload);
    const show=()=>{
      const file=data.files.find(file=>file.name===select.value);
      preview.replaceChildren();
      connect.disabled=del.disabled=upload.disabled=!file;
      if(!file){
        preview.append(el('p','note','还没有本地 LoRA，可先联网搜索下载。'));
        return;
      }
      if(file.reference){
        const image=el('img');
        image.src='/studio/lora-reference?'+new URLSearchParams({name:file.name,v:Date.now()});
        image.alt=file.name+' 本地参考图';
        preview.append(image);
      }else preview.append(el('p','note','尚无参考图，可在下方选择一张本地图片。'));
      preview.append(el('p','note','基础模型：'+file.base),el('p','note','触发词：'+((loraTriggerKey(file.name)!==undefined?loraTriggers(file.name):file.triggers?.join(', '))||'尚未填写，可在接入后设置')));
    };
    select.onchange=show;
    const applyFilter=()=>{
      const previous=select.value,models=(bridge?.app.graph._nodes||[]).filter(n=>n.mode!==2&&n.mode!==4).flatMap(n=>(n.widgets||[]).filter(w=>w.name==='ckpt_name').map(w=>compatibilityFamily(w.value))),q=find.value.trim().toLowerCase();
      const files=data.files.filter(f=>{
        const family=compatibilityFamily(f.base);
        return f.name.toLowerCase().includes(q)&&(filter.value==='all'||filter.value==='current'?(filter.value==='all'||family!=='unknown'&&models.includes(family)):family===filter.value);
      });
      select.replaceChildren();
      for(const f of files){
        const o=el('option','',f.name+' · '+f.base);
        o.value=f.name;
        select.append(o);
      }
      if(files.some(f=>f.name===previous))select.value=previous;
      count.textContent='显示 '+files.length+' / '+data.files.length+' 个 LoRA；筛选依据作者底模标注，未标注的模型不会列入匹配结果。';
      show();
      if(!files.length)preview.replaceChildren(el('p','note','没有匹配的本地 LoRA。请切换“全部底模”、清空名称搜索，或联网搜索。'));
    };
    filter.onchange=()=>{
      localStorage.setItem('studio-local-lora-filter',JSON.stringify(filter.value));
      applyFilter();
    };
    find.oninput=applyFilter;
    applyFilter();
    connect.onclick=async()=>{
      try{
        await connectLocalLora({name:select.value});
        $('#loraLibraryDialog').close();
      }catch(error){
        message(error.message,true);
        preview.append(el('p','error',error.message));
      }
    };
    reload.onclick=()=>renderLoraLibrary(select.value);
    upload.onchange=async()=>{
      try{
        if(!upload.files[0])return;
        const file=upload.files[0];
        if(file.size>16*1024**2)throw Error('参考图请小于 16 MB。');
        const response=await fetch('/studio/lora-reference?'+new URLSearchParams({name:select.value}),{method:'POST',body:file});
        if(!response.ok)throw Error((await response.json()).error||'图片保存失败。');
        await renderLoraLibrary(select.value);
      }catch(error){
        preview.append(el('p','error',error.message));
      }
    };
    del.onclick=async()=>{
      const name=select.value;
      const confirmed=await ask('把 '+name+' 移入模型回收区？其他工作流引用它时需要先恢复模型。',null,'删除 LoRA 文件');
      if(!confirmed)return;
      try{
        await request('/studio/lora-delete',{name});
        for(const node of [...bridge.app.graph._nodes])if(/LoraLoader/.test(node.type)&&node.widgets?.some(w=>w.name==='lora_name'&&String(w.value).replaceAll('\\','/')===name))await removeLora(node.id);
        await renderLoraLibrary();
        message('模型已移入回收区。');
      }catch(error){
        preview.append(el('p','error',error.message));
      }
    };
    root.append(el('h3','','模型回收区'));
    if(!data.trash.length)root.append(el('p','note','回收区为空。'));
    for(const item of data.trash){
      const row=el('div','local-lora-trash-row'),restore=el('button','','恢复');
      row.append(el('span','',item.name),restore);
      restore.onclick=async()=>{
        try{
          await request('/studio/lora-restore',{id:item.id});
          await renderLoraLibrary(item.name);
        }catch(error){
          row.append(el('span','error',error.message));
        }
      };
      root.append(row);
    }
    const jobs=data.jobs.filter(job=>['queued','downloading','checking'].includes(job.state));
    if(jobs.length)root.append(el('h3','','后台下载'));
    for(const job of jobs){
      const row=el('div','local-lora-trash-row'),cancel=el('button','','取消下载');
      row.append(el('span','',job.name||'模型下载中 · '+(job.received/1024**2).toFixed(1)+' MB'),cancel);
      cancel.onclick=async()=>{
        await request('/studio/lora-cancel',{id:job.id});
        await renderLoraLibrary(select.value);
      };
      root.append(row);
    }
  }catch(error){
    root.textContent=error.message;
  }
}

async function openPlatformAuth(){
  let dialog=$('#platformAuthDialog');
  if(!dialog){
    dialog=el('dialog');
    dialog.id='platformAuthDialog';
    dialog.setAttribute('aria-label','平台授权');
    const head=el('div','section-heading'),close=el('button','','关闭');
    head.append(el('h2','','平台授权'),close);
    close.onclick=()=>{
      for(const input of dialog.querySelectorAll('input'))input.value='';
      dialog.close();
    };
    dialog.append(head);
    dialog.addEventListener('close',()=>{
      for(const input of dialog.querySelectorAll('input'))input.value='';
    });
    dialog.append(el('p','note','令牌仅保存在本机，使用当前 Windows 用户加密。工作台只显示设置状态；下载时会自动使用对应平台令牌。'));
    for(const [platform,title,url]of [['civitai','Civitai','https://civitai.com/user/account'],['huggingface','Hugging Face','https://huggingface.co/settings/tokens']]){
      const section=el('section','auth-platform'),heading=el('div','section-heading'),status=el('span','pill'),link=el('a','','打开官网创建令牌 ↗');
      status.id='auth-state-'+platform;
      link.href=url;
      link.target='_blank';
      link.rel='noopener noreferrer';
      heading.append(el('h3','',title),status);
      section.append(heading,link);
      const guide=el('details','auth-guide');
      guide.open=true;
      guide.append(el('summary','','创建、导入与测试步骤'));
      const steps=el('ol');
      const instructions=platform==='civitai'?['打开上方官网，在账号设置的 API Keys / API 密钥中创建令牌，可命名为“小满工作台”。若提供权限选项，仅选读取 / 下载。','复制刚生成的令牌本身；不要复制用户名、密码、网页网址或 Bearer 前缀。','粘贴到下方，或选择 TXT 文件导入。点击“保存 Civitai 令牌”，再点“测试 Civitai 连接”。']:['打开上方官网，进入 Access Tokens，创建新令牌；选择 Read / 只读，或给所需模型仓库授予读取权限的细粒度令牌。','复制以 hf_ 开头的令牌本身。受限模型还需先在模型网页同意条款或申请访问。','粘贴到下方，或选择 TXT 文件导入。点击“保存 Hugging Face 令牌”，再点“测试 Hugging Face 连接”。'];
      for(const instruction of instructions)steps.append(el('li','',instruction));
      guide.append(steps,el('p','note','测试成功后重新搜索或下载。401 通常是令牌无效 / 过期；403 也可能是模型权限、条款或平台访问保护问题。'));
      const template=el('button','text-button','下载 '+title+' 空白 TXT 模板');
      template.onclick=()=>{
        const key=platform==='civitai'?'CIVITAI_API_KEY':'HF_TOKEN';
        const blob=new Blob([key+'=\n'],{type:'text/plain;charset=utf-8'}),url=URL.createObjectURL(blob),a=el('a');
        a.href=url;
        a.download=platform+'-token.txt';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
      };
      guide.append(template,el('p','note','模板等号后填写自己的令牌再导入；也可直接使用只有一行令牌的 TXT 文件。文本文件是明文，请不要转发。'));
      section.append(guide);
      const label=el('label','','粘贴 '+title+' 令牌'),input=el('input');
      input.type='password';
      input.id='auth-token-'+platform;
      input.autocomplete='off';
      input.spellcheck=false;
      input.placeholder='留空不会覆盖已保存令牌';
      label.htmlFor=input.id;
      section.append(label,input);
      const actions=el('div','actions wrap'),save=el('button','primary','保存 '+title+' 令牌'),test=el('button','','测试 '+title+' 连接'),clear=el('button','danger','清除 '+title+' 令牌'),message=el('p','note');
      message.id='auth-message-'+platform;
      message.setAttribute('role','status');
      actions.append(save,test,clear);
      section.append(actions,message);
      dialog.append(section);
      const fileLabel=el('label','','或从 '+title+' 纯文本文件导入'),fileInput=el('input');
      fileInput.type='file';
      fileInput.accept='.txt,.env,text/plain';
      fileInput.id='auth-file-'+platform;
      fileLabel.htmlFor=fileInput.id;
      section.insertBefore(fileLabel,actions);
      section.insertBefore(fileInput,actions);
      fileInput.onchange=async()=>{
        try{
          const file=fileInput.files[0];
          if(!file)return;
          if(file.size>65536)throw Error('文本文件请小于 64 KB。');
          input.value=parsePlatformTokenText(decodeLocalText(await file.arrayBuffer()),platform);
          message.textContent='已从本地文本读取令牌，尚未保存。请点击保存，再测试连接。';
        }catch(error){
          message.textContent=error.message;
        }finally{
          fileInput.value='';
        }
      };
      const run=async action=>{
        for(const button of actions.querySelectorAll('button'))button.disabled=true;
        message.textContent='正在处理…';
        try{
          await action();
        }catch(error){
          message.textContent=error.message;
        }finally{
          for(const button of actions.querySelectorAll('button'))button.disabled=false;
        }
      };
      save.onclick=()=>run(async()=>{
        if(!input.value.trim())throw Error('请先粘贴令牌；已有令牌不会被空白覆盖。');
        const token=input.value;
        input.value='';
        const result=await request('/studio/platform-auth',{platform,token});
        paintPlatformAuth(result);
        message.textContent='已加密保存。可点击测试连接，再重试搜索或下载。';
      });
      test.onclick=()=>run(async()=>{
        if(input.value.trim())throw Error('请先保存刚填写的令牌，再测试连接。');
        message.textContent='正在连接 '+title+'…';
        const result=await request('/studio/platform-auth-test',{platform});
        message.textContent=result.message;
      });
      clear.onclick=()=>run(async()=>{
        input.value='';
        paintPlatformAuth(await request('/studio/platform-auth',{platform,clear:true}));
        message.textContent='已清除本机保存的此平台令牌。';
      });
    }
    dialog.append(el('p','note','建议创建仅下载 / 只读权限的令牌。需要接受模型条款、申请权限或付费时，请先在官网完成；令牌不能替代这些授权。'));
    document.body.append(dialog);
  }
  if(!dialog.open)dialog.showModal();
  try{
    paintPlatformAuth(await request('/studio/platform-auth'));
  }catch(error){
    message(error.message,true);
  }
}
function paintPlatformAuth(data){
  for(const platform of ['civitai','huggingface'])$('#auth-state-'+platform).textContent=data.platforms[platform].configured?'已设置 · 不显示原文':'未设置';
  if(data.error)for(const platform of ['civitai','huggingface'])$('#auth-message-'+platform).textContent=data.error;
}

function parsePlatformTokenText(text,platform){
  if(typeof text!=='string'||text.length>65536)throw Error('文本文件请小于 64 KB。');
  const keys={civitai:['CIVITAI_API_KEY','CIVITAI_TOKEN'],huggingface:['HF_TOKEN','HUGGINGFACE_TOKEN','HUGGINGFACE_HUB_TOKEN']};
  if(!keys[platform])throw Error('不支持的平台。');
  const named=[],bare=[];
  let other=false;
  for(let line of text.replace(/^\uFEFF/,'').split(/\r?\n/)){
    line=line.trim();
    if(!line||line.startsWith('#'))continue;
    line=line.replace(/^export\s+/,'');
    const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*?)\s*$/);
    if(match){
      const key=match[1].toUpperCase();
      let value=match[2].replace(/\s+#.*$/,'').trim();
      if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
      if(keys[platform].includes(key))named.push(value);
      else if(['TOKEN','API_KEY','AUTHORIZATION'].includes(key))bare.push(value.replace(/^Bearer\s+/i,''));
      else if(Object.values(keys).flat().includes(key))other=true;
    }else bare.push(line.replace(/^Bearer\s+/i,''));
  }
  const candidates=[...new Set(named.length?named:bare)];
  if(candidates.length!==1)throw Error(other&&!candidates.length?'文件里没有当前平台的令牌，请选择对应平台导入。':'请只保留一个令牌，或使用明确的平台名称，例如 HF_TOKEN=… 。');
  const value=candidates[0];
  if(!value||value.length>4096||! /^[A-Za-z0-9_.\-]+$/.test(value))throw Error('未识别到有效令牌；请使用一行令牌或 KEY=令牌 格式。');
  if(platform==='civitai'&&value.startsWith('hf_'))throw Error('这看起来是 Hugging Face 令牌，请在 Hugging Face 区域导入。');
  return value;
}

function decodeLocalText(buffer){
  const bytes=new Uint8Array(buffer),encoding=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
  try{
    return new TextDecoder(encoding,{fatal:true}).decode(buffer);
  }catch{throw Error('文本编码无法识别，请将文件另存为 UTF-8 纯文本。');}
}
function openTextTags(item=null,version=null){
  if(!current||busy||switching){
    message('请先载入工作流，等待当前操作完成。',true);
    return;
  }
  $('#textTagsDialog')?.remove();
  const target=current,dialog=el('dialog');
  dialog.id='textTagsDialog';
  dialog.setAttribute('aria-label','文字标签导入');
  const heading=el('div','section-heading'),close=el('button','','关闭');
  heading.append(el('h2','','文字标签导入 · 无需下载 LoRA'),close);
  close.onclick=()=>dialog.close();
  dialog.append(heading);
  dialog.append(el('p','note','选中的词只作为文字加入正向提示词，不下载或加载 LoRA，也不调用千问。文字标签不能保证复现 LoRA 的参考图效果。'));
  if(item)dialog.append(el('p','note','来源：'+item.name+' · '+(version?.name||'')));
  const label=el('label','','待导入的绘图标签'),text=el('textarea');
  text.id='textTagsInput';
  label.htmlFor=text.id;
  text.placeholder='粘贴或导入自己的绘图标签，例如 watercolor, soft lighting, sitting by window';
  text.value=(version?.triggers||[]).join(', ');
  const add=words=>{
    const tags=splitTags(text.value.replace(/\r?\n/g,', '));
    for(const word of words)if(!tags.some(tag=>tag.toLowerCase()===word.toLowerCase()))tags.push(word);
    text.value=tags.join(', ');
  };
  for(const [title,words,note]of [['版本触发词',version?.triggers||[],'触发词来自模型作者；未加载 LoRA 时，专属角色名不一定能产生同样效果。'],['平台 Tags',item?.tags||[],'平台 Tags 常是分类信息，建议挑选与画面有关的角色、画风、动作词。']]){
    if(!words.length)continue;
    const details=el('details','text-tag-candidates');
    details.open=true;
    details.append(el('summary','',title),el('p','note',note));
    const chips=el('div','online-tag-list');
    for(const word of words){
      const chip=el('button','online-tag',word);
      chip.onclick=()=>add([word]);
      chips.append(chip);
    }
    const all=el('button','text-button','选入全部'+title);
    all.onclick=()=>add(words);
    details.append(chips,all);
    dialog.append(details);
  }
  dialog.append(label,text);
  const fileLabel=el('label','','从本地 TXT 导入标签'),file=el('input');
  file.type='file';
  file.accept='.txt,text/plain';
  file.id='textTagsFile';
  fileLabel.htmlFor=file.id;
  dialog.append(fileLabel,file);
  const feedback=el('p','note');
  feedback.setAttribute('role','status');
  feedback.id='textTagsStatus';
  file.onchange=async()=>{
    try{
      const selected=file.files[0];
      if(!selected)return;
      if(selected.size>1024*1024)throw Error('标签文件请小于 1 MB。');
      text.value=decodeLocalText(await selected.arrayBuffer());
      feedback.textContent='已读取本地文本；核对后点击加入正向提示词。';
    }catch(error){
      feedback.textContent=error.message;
    }finally{
      file.value='';
    }
  };
  const actions=el('div','actions wrap'),apply=el('button','primary','加入正向提示词'),clear=el('button','','清空待导入');
  clear.onclick=()=>{
    text.value='';
  };
  actions.append(apply,clear);
  dialog.append(actions,feedback);
  apply.onclick=()=>{
    const positive=fieldBindings.find(binding=>!binding.negative);
    if(current!==target||busy||switching||!positive){
      feedback.textContent='当前工作流已变化或正在处理任务，请重新打开导入。';
      return;
    }
    const incoming=splitTags(text.value.replace(/\r?\n/g,', '));
    if(!incoming.length){
      feedback.textContent='请先选择、粘贴或导入标签。';
      return;
    }
    const tags=splitTags(positive.input.value),added=[];
    for(const tag of incoming)if(!tags.some(old=>old.toLowerCase()===tag.toLowerCase())){
      tags.push(tag);
      added.push(tag);
    }
    positive.input.value=tags.join(', ');
    update(positive.node,positive.widget,positive.input.value);
    syncOutfitFromPositive();
    scheduleTranslation(positive);
    remember();
    dialog.close();
    message('已加入 '+added.length+' 个文字标签；没有下载模型，也没有运行千问。可核对提示词后直接生成。');
  };
  document.body.append(dialog);
  dialog.showModal();
}

let promptPresetData={items:[],trash:[]},promptPresetDraft=null,promptPresetFieldEditors=[],promptPresetMetaEditors={};
function capturePromptPreset(){
  if(!current||!fieldBindings.length)throw Error('请先载入包含提示词的工作流。');
  persistNotes();
  const context={checkpoint:bridge.app.graph._nodes.filter(node=>/CheckpointLoader/.test(node.type)).map(node=>node.widgets?.find(widget=>widget.name==='ckpt_name')?.value).filter(Boolean),loras:activeLoras().map(name=>({name,triggers:loraTriggers(name)||''}))};
  return {schema_version:1,retained_tokens:triggerWords(),fields:fieldBindings.map(binding=>({negative:binding.negative,widget_name:binding.widget.name,text:binding.input.value})),meta:structuredClone(notes[current]),model_context:context};
}
function applyPromptPreset(payload,restoreExact=false){
  if(busy||switching||!current)throw Error('请先等待当前操作完成，并载入工作流。');
  const assignments=[];
  for(const negative of [false,true]){
    const saved=payload.fields.filter(field=>field.negative===negative),targets=fieldBindings.filter(binding=>binding.negative===negative);
    if(saved.length&&!targets.length)throw Error('当前工作流缺少'+(negative?'负向':'正向')+'提示词框，请使用匹配的工作流。');
    if(saved.length>1&&saved.length!==targets.length)throw Error('方案含多个'+(negative?'负向':'正向')+'提示词框，与当前工作流不匹配。请改用原工作流，或从方案编辑区复制。');
    for(const [index,binding]of targets.entries())assignments.push([binding,saved[index]?.text??saved[0]?.text??'']);
  }
  if(!assignments.length)throw Error('当前工作流没有可载入的提示词框。');
  const meta=payload.meta||{};
  suppressedPromptTags=Array.isArray(meta.suppressed_tags)?[...meta.suppressed_tags]:[];
  promptRules=normalizedPromptRules(meta.prompt_rules);
  for(const[binding,text]of assignments){
    binding.input.value=text;
    update(binding.node,binding.widget,text);
  }
  $('#semanticMode').value=meta.semantic_mode||'structured';
  $('#semanticInstruction').value=meta.semantic_instruction||'';
  $('#semanticUnderstanding').textContent='';
  $('#idea').value=meta.idea??'';
  $('#protected').value=meta.protected??'';
  if(!restoreExact){
    const effective=triggerWords().map(word=>word.toLowerCase()),missing=(payload.retained_tokens||[]).filter(word=>!effective.includes(word.toLowerCase()));
    if(missing.length)$('#protected').value=[$('#protected').value,...missing].filter(Boolean).join(', ');
  }
  for(const[group,id]of Object.entries(settingFields))$('#'+id).value=meta[{character:'character',outfit:'outfit',other:'other_features'}[group]]??'';
  $('#lockCharacter').checked=meta.lockCharacter!==false;
  $('#lockOutfit').checked=meta.lockOutfit===true;
  $('#lockOther').checked=meta.lockOther!==false;
  appliedSettingGroups=Object.fromEntries(Object.entries(settingFields).map(([group,id])=>[group,$('#'+id).value]));
  selectedStyles=(meta.selectedStyles||[]).filter(id=>settings.styles.some(style=>style.id===id));
  styleInserted=structuredClone(meta.styleInserted||{});
  selectedQuickTags={actions:[],scenes:[]};
  quickInserted=structuredClone(meta.quickInserted||{actions:{},scenes:{}});
  for(const group of ['actions','scenes'])selectedQuickTags[group]=(meta.selectedQuickTags?.[group]||[]).filter(id=>(settings[group]||[]).some(tag=>tag.id===id));
  undo=null;
  undoSettings=null;
  render();
  remember();
}
function loadPromptPreset(item){
  const target=current,previous=capturePromptPreset();
  applyPromptPreset(item.payload);
  $('#promptPresetDialog')?.close();
  message('已载入提示词方案「'+(item.name||'未命名方案')+'」。模型与生成参数沿用当前工作流。');
  const button=el('button','text-button','撤销本次载入');
  button.onclick=()=>{
    try{
      if(current!==target)throw Error('已切换工作流，请回到原工作流再撤销。');
      applyPromptPreset(previous,true);
      message('已恢复载入前的整套提示词。');
    }catch(error){
      message(error.message,true);
    }
  };
  const notice=el('div','preset-load-notice');
  notice.id='presetLoadNotice';
  notice.append(el('span','','已载入：'+(item.name||'未命名方案')),button);
  $('.prompt-tools')?.after(notice);
}
async function saveCurrentPromptPreset(){
  try{
    const payload=capturePromptPreset(),name=await ask('保存正向、负向及角色 / 服装 / 保留词等文字设置。模型和采样参数不随方案替换。',current.replace(/\.json$/,'')+' · 提示词','保存提示词方案');
    if(!name)return;
    const item=await request('/studio/prompt-presets',{name,note:'',payload});
    message('整套提示词已保存为「'+item.name+'」。');
    const open=el('button','text-button','打开我的提示词方案');
    open.onclick=()=>openPromptPresets(item.id);
    $('#presetLoadNotice')?.remove();
    const notice=el('div','preset-load-notice');
    notice.id='presetLoadNotice';
    notice.append(el('span','','已保存：'+item.name),open);
    $('.prompt-tools')?.after(notice);
  }catch(error){
    message(error.message,true);
  }
}
function ensurePromptPresetDialog(){
  if($('#promptPresetDialog'))return;
  const dialog=el('dialog');
  dialog.id='promptPresetDialog';
  dialog.setAttribute('aria-label','我的提示词方案');
  const head=el('div','section-heading'),close=el('button','','关闭');
  head.append(el('h2','','我的提示词方案'),close);
  close.onclick=()=>dialog.close();
  dialog.append(head,el('p','note','完整保存文字设置，跨工作流使用。点击列表“载入”即可应用；修改后请点“保存修改”。载入不更换模型或生成参数，也不自动运行千问或生成图片。'));
  const grid=el('div','preset-grid'),side=el('div','preset-sidebar'),search=el('input');
  search.id='presetSearch';
  search.placeholder='搜索名称、备注或提示词…';
  search.setAttribute('aria-label','搜索提示词方案');
  search.oninput=renderPromptPresetList;
  const fresh=el('button','','＋ 从当前工作台新建');
  fresh.onclick=()=>{
    try{
      promptPresetDraft={name:'',note:'',payload:capturePromptPreset()};
      renderPromptPresetList();
      renderPromptPresetEditor();
    }catch(error){
      $('#presetFeedback').textContent=error.message;
    }
  };
  const list=el('div');
  list.id='presetList';
  side.append(search,fresh,list);
  const editor=el('div');
  editor.id='presetEditor';
  grid.append(side,editor);
  dialog.append(grid);
  const trash=el('details','preset-trash');
  trash.append(el('summary','','已删除方案 · 可恢复'));
  const trashBody=el('div');
  trashBody.id='presetTrash';
  trash.append(trashBody);
  dialog.append(trash);
  const feedback=el('p','note');
  feedback.id='presetFeedback';
  feedback.setAttribute('role','status');
  dialog.append(feedback);
  document.body.append(dialog);
}
async function openPromptPresets(identity=null){
  ensurePromptPresetDialog();
  if(!$('#promptPresetDialog').open)$('#promptPresetDialog').showModal();
  try{
    await refreshPromptPresets(identity);
  }catch(error){
    $('#presetFeedback').textContent=error.message;
  }
}
async function refreshPromptPresets(identity=null){
  promptPresetData=await request('/studio/prompt-presets');
  promptPresetDraft=structuredClone(promptPresetData.items.find(item=>item.id===(identity||promptPresetDraft?.id))||promptPresetData.items[0]||{name:'',note:'',payload:capturePromptPreset()});
  renderPromptPresetList();
  renderPromptPresetEditor();
  renderPromptPresetTrash();
}
function renderPromptPresetList(){
  const root=$('#presetList'),query=$('#presetSearch').value.trim().toLowerCase();
  root.replaceChildren();
  const filtered=promptPresetData.items.filter(item=>(item.name+' '+item.note+' '+JSON.stringify(item.payload)).toLowerCase().includes(query));
  if(!filtered.length)root.append(el('p','note',query?'没有匹配的方案。':'尚未保存方案，可从当前工作台新建。'));
  for(const item of filtered){
    const row=el('div','preset-item'+(item.id===promptPresetDraft?.id?' active':'')),edit=el('button','preset-name',item.name),load=el('button','text-button','载入');
    edit.title='编辑方案 '+item.name;
    edit.onclick=()=>{
      promptPresetDraft=structuredClone(item);
      renderPromptPresetList();
      renderPromptPresetEditor();
    };
    load.setAttribute('aria-label','载入提示词方案 '+item.name);
    load.onclick=()=>{
      try{
        loadPromptPreset(item);
      }catch(error){
        $('#presetFeedback').textContent=error.message;
      }
    };
    row.append(edit,load);
    root.append(row);
  }
}
function collectPromptPresetEditor(){
  const item=structuredClone(promptPresetDraft);
  item.name=$('#presetName').value.trim();
  item.note=$('#presetNote').value;
  item.payload.retained_tokens=splitTags($('#presetRetained').value.replace(/\r?\n/g,', '));
  item.payload.fields=promptPresetFieldEditors.map(({field,input})=>({...field,text:input.value}));
  item.payload.meta??={};
  for(const [key,input]of Object.entries(promptPresetMetaEditors))item.payload.meta[key]=input.type==='checkbox'?input.checked:input.value;
  return item;
}
function renderPromptPresetEditor(){
  const root=$('#presetEditor');
  root.replaceChildren();
  promptPresetFieldEditors=[];
  promptPresetMetaEditors={};
  const item=promptPresetDraft;
  const addInput=(title,id,value,textarea=false)=>{
    const label=el('label','',title),input=el(textarea?'textarea':'input');
    input.id=id;
    label.htmlFor=id;
    input.value=value??'';
    root.append(label,input);
    return input;
  };
  addInput('方案名称','presetName',item.name);
  addInput('备注 / 用途','presetNote',item.note,true).className='preset-note';
  for(const[fieldIndex,field]of item.payload.fields.entries()){
    const input=addInput((field.negative?'负向':'正向')+'提示词 · '+(fieldIndex+1),'presetText'+fieldIndex,field.text,true);
    promptPresetFieldEditors.push({field,input});
  }
  const details=el('details','preset-meta');
  details.append(el('summary','','角色、服装、配饰与联动设置'));
  const meta=item.payload.meta||{};
  for(const[key,title]of [['character','角色基础特征'],['outfit','服装与鞋袜'],['other_features','配饰与其他设定'],['protected','额外保留词'],['idea','中文想法']]){
    const label=el('label','',title),input=el('textarea');
    input.id='presetMeta-'+key;
    label.htmlFor=input.id;
    input.value=meta[key]??'';
    details.append(label,input);
    promptPresetMetaEditors[key]=input;
  }
  for(const[key,title,checked]of [['lockCharacter','锁定角色特征',meta.lockCharacter!==false],['lockOutfit','锁定服装',meta.lockOutfit===true],['lockOther','锁定其他设定',meta.lockOther!==false]]){
    const label=el('label','check'),input=el('input');
    input.type='checkbox';
    input.checked=checked;
    label.append(input,' '+title);
    details.append(label);
    promptPresetMetaEditors[key]=input;
  }
  const applied={character:meta.character||'',outfit:meta.outfit||'',other_features:meta.other_features||''};
  for(const key of ['character','outfit','other_features'])promptPresetMetaEditors[key].oninput=()=>{
    const positive=promptPresetFieldEditors.find(editor=>!editor.field.negative);
    if(!positive)return;
    const old=splitTags(applied[key]).map(plainTag),others=['character','outfit','other_features'].filter(name=>name!==key).flatMap(name=>splitTags(promptPresetMetaEditors[name].value).map(plainTag));
    const tags=splitTags(positive.input.value).filter(tag=>!old.includes(plainTag(tag))||others.includes(plainTag(tag)));
    for(const tag of splitTags(promptPresetMetaEditors[key].value))if(!tags.some(value=>value.toLowerCase()===tag.toLowerCase()))tags.push(tag);
    positive.input.value=tags.join(', ');
    applied[key]=promptPresetMetaEditors[key].value;
  };
  for(const editor of promptPresetFieldEditors)if(!editor.field.negative)editor.input.oninput=()=>{
    if(!promptPresetMetaEditors.lockOutfit.checked){
      const outfit=settingGroups(editor.input.value).outfit;
      promptPresetMetaEditors.outfit.value=outfit;
      applied.outfit=outfit;
    }
  };
  const retainedLabel=el('label','','随方案保留的触发词 / 专名'),retained=el('textarea');
  retained.id='presetRetained';
  retainedLabel.htmlFor=retained.id;
  retained.value=(item.payload.retained_tokens||[]).join(', ');
  details.append(retainedLabel,retained);
  root.append(details);
  const context=item.payload.model_context||{},names=[...(context.checkpoint||[]),...(context.loras||[]).map(lora=>lora.name)];
  if(names.length)root.append(el('p','note','保存时使用的模型 / LoRA：'+names.join(' · ')+'。载入时请自行核对兼容性。'));
  const actions=el('div','actions wrap'),save=el('button','primary','保存修改'),load=el('button','','载入到工作台'),copy=el('button','','另存为新方案'),capture=el('button','','用当前工作台覆盖'),del=el('button','danger','删除方案');
  del.disabled=!item.id;
  actions.append(save,load,copy,capture,del);
  root.append(actions,el('p','note','修改后点“保存修改”持久保存；“载入”只应用当前编辑内容。选中的画风、动作、场景标签及其插入记录会随方案保留。'));
  const handle=async action=>{
    for(const button of actions.querySelectorAll('button'))button.disabled=true;
    try{
      await action();
    }catch(error){
      $('#presetFeedback').textContent=error.message;
    }finally{
      for(const button of actions.querySelectorAll('button'))button.disabled=false;
      del.disabled=!promptPresetDraft.id;
    }
  };
  save.onclick=()=>handle(async()=>{
    const result=await request('/studio/prompt-presets',collectPromptPresetEditor());
    await refreshPromptPresets(result.id);
    $('#presetFeedback').textContent='方案已保存。';
  });
  load.onclick=()=>{
    try{
      loadPromptPreset(collectPromptPresetEditor());
    }catch(error){
      $('#presetFeedback').textContent=error.message;
    }
  };
  copy.onclick=()=>handle(async()=>{
    const draft=collectPromptPresetEditor(),name=await ask('输入新方案名称，原方案会保留。',draft.name+' 副本','另存提示词方案');
    if(!name)return;
    delete draft.id;
    draft.name=name;
    const result=await request('/studio/prompt-presets',draft);
    await refreshPromptPresets(result.id);
    $('#presetFeedback').textContent='已另存为新方案。';
  });
  capture.onclick=()=>{
    try{
      const draft=collectPromptPresetEditor();
      draft.payload=capturePromptPreset();
      promptPresetDraft=draft;
      renderPromptPresetEditor();
      $('#presetFeedback').textContent='已读取当前工作台内容；点击保存修改后才会更新已保存方案。';
    }catch(error){
      $('#presetFeedback').textContent=error.message;
    }
  };
  del.onclick=()=>handle(async()=>{
    await request('/studio/prompt-presets/delete',{id:item.id});
    await refreshPromptPresets();
    $('#presetFeedback').textContent='方案已移入回收区，可在下方恢复。';
  });
}
function renderPromptPresetTrash(){
  const root=$('#presetTrash');
  root.replaceChildren();
  if(!promptPresetData.trash.length)root.append(el('p','note','回收区为空。'));
  for(const item of promptPresetData.trash){
    const row=el('div','local-lora-trash-row'),restore=el('button','','恢复');
    restore.setAttribute('aria-label','恢复提示词方案 '+item.name);
    row.append(el('span','',item.name),restore);
    restore.onclick=async()=>{
      try{
        await request('/studio/prompt-presets/restore',{id:item.id});
        await refreshPromptPresets(item.id);
        $('#presetFeedback').textContent='方案已恢复。';
      }catch(error){
        $('#presetFeedback').textContent=error.message;
      }
    };
    root.append(row);
  }
}

let promptRuleCatalog=null,promptRules=null;
function normalizedPromptRules(value){
  const defaults=promptRuleCatalog?.defaults||{enabled:true,positive:[],negative:['quality','anatomy','hands','feet'],explicit_exclusions:true,adult_additions:false};
  const source=value&&typeof value==='object'?value:defaults,result={enabled:source.enabled!==false,adult_additions:source.adult_additions===true,explicit_exclusions:source.explicit_exclusions!==false};
  for(const kind of ['positive','negative']){
    const ids=(promptRuleCatalog?.[kind]||[]).map(group=>group.id);
    result[kind]=(Array.isArray(source[kind])?source[kind]:defaults[kind]).filter(id=>ids.includes(id));
  }
  return result;
}
function updatePromptRuleSummary(){
  const summary=$('#promptRuleSummary');
  if(!summary||!promptRuleCatalog)return;
  const rules=promptRules||normalizedPromptRules();
  renderDetailScope(rules);
  const names=(kind)=>promptRuleCatalog[kind].filter(group=>rules[kind].includes(group.id)).map(group=>group.name).join('、');
  summary.textContent='千问正向补充：'+(names('positive')||'不自行补充')+'；基础负向：'+(names('negative')||'不自动添加')+'；成人向补充：'+(rules.adult_additions?'开启':'关闭')+'。规则随当前工作流和提示词方案保存。';
}
function savePromptRuleChoices(){
  promptRules=normalizedPromptRules(promptRules);
  persistNotes();
  updatePromptRuleSummary();
}
function openPromptRules(){
  if(!promptRuleCatalog)return;
  promptRules=normalizedPromptRules(promptRules);
  $('#promptRulesDialog')?.remove();
  const dialog=el('dialog');
  dialog.id='promptRulesDialog';
  dialog.setAttribute('aria-label','千问生成规则');
  const head=el('div','section-heading rule-head'),close=el('button','','关闭');
  head.append(el('h2','','千问生成规则'),close);
  close.onclick=()=>dialog.close();
  dialog.append(head);
  dialog.append(el('p','note','这些开关只控制自动补充。你明确描述的内容、手工提示词、LoRA 触发词和锁定设定继续保留；不会因为关闭某一类而自动删词。'));
  for(const kind of ['positive','negative']){
    dialog.append(el('h3','',kind==='positive'?'正向 · 允许千问自行补充':'负向 · 自动补齐基础修正词'));
    const grid=el('div','rule-grid '+kind);
    for(const group of promptRuleCatalog[kind]){
      const card=el('div','rule-option'),label=el('label','check'),input=el('input');
      input.type='checkbox';
      input.checked=promptRules[kind].includes(group.id);
      input.id='rule-'+kind+'-'+group.id;
      label.htmlFor=input.id;
      label.append(input,' '+group.name);
      input.onchange=()=>{
        const selected=new Set(promptRules[kind]);
        if(input.checked)selected.add(group.id);
        else selected.delete(group.id);
        promptRules[kind]=[...selected];
        savePromptRuleChoices();
      };
      card.append(label);
      if(kind==='negative')card.append(el('small','rule-terms',group.tags.join(', ')));
      grid.append(card);
    }
    dialog.append(grid);
    if(kind==='positive')dialog.append(el('p','note','默认不自行添加正向细节，只忠实整理你的描述。允许补充某类时，也应遵守角色与服装锁定。'));
  }
  const adult=el('label','check adult-rule'),adultInput=el('input');
  adultInput.type='checkbox';
  adultInput.checked=promptRules.adult_additions;
  adultInput.id='adultPromptAdditions';
  adult.htmlFor=adultInput.id;
  adult.append(adultInput,' 限制级开关 · 允许成人向自动补充');
  adultInput.onchange=()=>{
    promptRules.adult_additions=adultInput.checked;
    savePromptRuleChoices();
  };
  dialog.append(adult,el('p','note','仅用于明确成年的角色。关闭只停止相关自动补充，不删手写词，也不自动加入 nsfw、nude、sfw 等限制词。'));
  const explicit=el('label','check'),explicitInput=el('input');
  explicitInput.type='checkbox';
  explicitInput.checked=promptRules.explicit_exclusions;
  explicitInput.id='ruleExplicitExclusions';
  explicit.htmlFor=explicitInput.id;
  explicit.append(explicitInput,' 按我写的“不要……”翻译额外负向排除词');
  explicitInput.onchange=()=>{
    promptRules.explicit_exclusions=explicitInput.checked;
    savePromptRuleChoices();
  };
  dialog.append(explicit,el('p','note','已存在的手工负向词会保留。勾选“同时整理负面提示词”时，下次千问整理会补齐上面选中的基础词；构图和文字水印默认不自动排除。'));
  const actions=el('div','actions wrap'),fill=el('button','primary','立即填入基础负向'),reset=el('button','','恢复默认规则');
  actions.append(fill,reset);
  dialog.append(actions);
  const feedback=el('p','note');
  feedback.id='promptRulesFeedback';
  feedback.setAttribute('role','status');
  dialog.append(feedback);
  reset.onclick=()=>{
    promptRules=normalizedPromptRules(promptRuleCatalog.defaults);
    savePromptRuleChoices();
    dialog.close();
    openPromptRules();
  };
  fill.onclick=()=>{
    if(busy||switching){
      feedback.textContent='请等待当前操作完成。';
      return;
    }
    const negative=fieldBindings.find(binding=>binding.negative);
    if(!negative){
      feedback.textContent='这个工作流没有可填写的负向提示词框。';
      return;
    }
    const previous=negative.input.value,target=current,tags=splitTags(previous),seen=new Set(tags.map(plainTag));
    let count=0;
    for(const group of promptRuleCatalog.negative)if(promptRules.negative.includes(group.id))for(const tag of group.tags)if(!seen.has(plainTag(tag))){
      tags.push(tag);
      seen.add(plainTag(tag));
      count++;
    }
    negative.input.value=tags.join(', ');
    update(negative.node,negative.widget,negative.input.value);
    scheduleTranslation(negative);
    remember();
    feedback.textContent='已补齐 '+count+' 个基础负向词；没有调用千问，也没有生成图片。';
    const undoButton=el('button','text-button','撤销本次填入');
    undoButton.onclick=()=>{
      if(current!==target)return;
      negative.input.value=previous;
      update(negative.node,negative.widget,previous);
      scheduleTranslation(negative);
      remember();
      feedback.textContent='已恢复原负向提示词。';
    };
    feedback.append(' ',undoButton);
  };
  document.body.append(dialog);
  dialog.showModal();
}
const promptRulesButton=el('button','text-button','完整生成规则 ↗');
promptRulesButton.id='openPromptRules';
promptRulesButton.onclick=openPromptRules;
$('#customPromptDetails').hidden=true;
$('#customPromptDetails').after(promptRulesButton);
const promptRulesSummary=el('p','note');
promptRulesSummary.id='promptRuleSummary';
$('#composeStatus').after(promptRulesSummary);

// The same cached CPU translation pipeline serves editable LoRA/character fields.
for(const id of ['characterFeatures','outfitFeatures','otherFeatures','protected']){
  const input=$('#'+id);
  addChinesePreview(input,input.parentElement);
}
$('#semanticMode').onchange=persistNotes;
$('#semanticInstruction').oninput=persistNotesSoon;

$('#enablePromptDetails').onclick=()=>{
  promptRules=normalizedPromptRules(promptRules);
  promptRules.enabled=true;
  promptRules.positive=[...new Set([...promptRules.positive,'lighting','scene','composition'])];
  savePromptRuleChoices();
  message('已允许适度补充光照、背景和构图；可在自选补充类别中调整。');
};
$('#disablePromptDetails').onclick=()=>{
  promptRules=normalizedPromptRules(promptRules);
  promptRules.positive=[];
  promptRules.adult_additions=false;
  savePromptRuleChoices();
  message('已关闭正向自动补充，继续保留并整理你写出的内容。');
};
$('#customPromptDetails').onclick=openPromptRules;

function renderDetailScope(rules){
  const root=$('#detailScopeOptions');
  if(!root||!promptRuleCatalog)return;
  root.replaceChildren();
  for(const group of promptRuleCatalog.positive){
    const label=el('label','scope-choice'),box=el('input');
    box.type='checkbox';
    box.checked=rules.positive.includes(group.id);
    box.id='scope-'+group.id;
    label.htmlFor=box.id;
    label.append(box,el('span','',group.name));
    box.onchange=()=>{
      promptRules=normalizedPromptRules(promptRules);
      promptRules.enabled=true;
      const ids=new Set(promptRules.positive);
      if(box.checked)ids.add(group.id);
      else ids.delete(group.id);
      promptRules.positive=[...ids];
      savePromptRuleChoices();
    };
    root.append(label);
  }
  $('#detailScopeCount').textContent=rules.positive.length?'已选 '+rules.positive.length+' 项':'只整理原文';
}

document.addEventListener('click',event=>{
  const menu=$('.header-menu');
  if(menu&&(!menu.contains(event.target)||event.target.closest('button')))menu.open=false;
});

function locateEnglish(binding,part){
  const input=binding.input;
  if(!input.isConnected)return;
  if(input.value!==part.source){
    scheduleTranslation(binding,0);
    message('内容刚刚变化，中文释义已更新，请重新点击对应词。');
    return;
  }
  for(let parent=input.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS')parent.open=true;
  input.focus({preventScroll:true});
  input.setSelectionRange(part.start,part.end);
  binding.selectedStart=part.start;
  if(input.tagName==='TEXTAREA'){
    const mirror=document.createElement('div'),style=getComputedStyle(input);
    for(const name of ['font','lineHeight','letterSpacing','padding','boxSizing','wordBreak','overflowWrap','tabSize'])mirror.style[name]=style[name];
    Object.assign(mirror.style,{position:'fixed',left:'-99999px',top:'0',width:input.clientWidth+'px',whiteSpace:'pre-wrap',visibility:'hidden'});
    mirror.append(document.createTextNode(input.value.slice(0,part.start)));
    const mark=document.createElement('span');
    mark.textContent=input.value.slice(part.start,part.end)||' ';
    mirror.append(mark);
    document.body.append(mirror);
    input.scrollTop=Math.max(0,mark.offsetTop-input.clientHeight/2);
    mirror.remove();
  }
  input.scrollIntoView({behavior:'smooth',block:'center',inline:'nearest'});
  input.classList.add('translation-target');
  setTimeout(()=>input.classList.remove('translation-target'),1600);
  binding.out.querySelectorAll('.translation-tag').forEach(button=>button.classList.toggle('selected',button.title==='定位英文：'+part.source.slice(part.start,part.end)));
}

// Explicit, reversible tuning: keep image size, model, seed, CFG and denoise intact.
// Names/metadata are evidence of a training family, not proof of visual compatibility.
function compatibilityFamily(text){
  text=String(text||'').toLowerCase();
  if(/noob|illustrious/.test(text))return 'illustrious';
  if(/pony/.test(text))return 'pony';
  if(/sd[ _.-]*1[._ ]?5|stable.diffusion.v?1/.test(text))return 'sd15';
  if(/sd[ _.-]*3|stable.diffusion.3/.test(text))return 'sd3';
  if(/flux/.test(text))return 'flux';
  if(/sdxl|stable.diffusion.xl/.test(text))return 'sdxl';
  return 'unknown';
}
function assessCompatibility(model,base){
  const family=compatibilityFamily(model),loraFamily=compatibilityFamily(base);
  let level='unknown',reason='现有模型名称或 LoRA 底模信息不足，兼容性未确认。请参考作者说明。';
  if(family!=='unknown'&&loraFamily!=='unknown'){
    if(family===loraFamily)return {level:'same',reason:'训练体系标签一致；实际效果仍取决于作者训练和参数。'};
    const xl=new Set(['sdxl','pony','illustrious']);
    if(xl.has(family)&&xl.has(loraFamily)){
      if(family==='sdxl'||loraFamily==='sdxl')reason='虽然属于 SDXL 架构，但训练体系信息不足，角色和画风效果需实际验证。';
      else {
        level='risk';
        reason='Pony 与 Illustrious / NoobAI 训练体系不同，可能出现模糊、角色特征偏移或画风异常。';
      }
    }else {
      level='risk';
      reason='基础模型与 LoRA 的模型系列不同，可能无法加载或出现明显异常。';
    }
  }
  return {level,reason};
}
function compatibilityIssues(){
  const graph=bridge?.app.graph;
  if(!graph)return [];
  const value=(n,name)=>n.widgets?.find(w=>w.name===name)?.value;
  const origin=(n,slot)=>{
    const input=n.inputs?.find(i=>i.name===slot),link=graph.links?.[input?.link];
    return link&&graph.getNodeById(link.origin_id);
  };
  const checkpoint=n=>{
    const seen=new Set();
    while(n&&!seen.has(n.id)){
      seen.add(n.id);
      if(value(n,'ckpt_name'))return n;
      n=origin(n,'model');
    }
    return null;
  };
  const issues=[];
  for(const n of graph._nodes){
    if(!/LoraLoader/.test(n.type)||n.mode===2||n.mode===4||!n.widgets?.some(w=>/^strength_/.test(w.name)&&Number(w.value)!==0))continue;
    const name=String(value(n,'lora_name')||'');
    if(!name)continue;
    const ckpt=checkpoint(origin(n,'model')),model=ckpt?String(value(ckpt,'ckpt_name')):'未识别到基础模型';
    const entry=localLoraCatalog.find(f=>loraKey(f.name)===loraKey(name)),base=entry?.base||'未标注';
    const {level,reason}=assessCompatibility(model,base);
    if(level==='same')continue;
    issues.push({node:n.id,name,model,base,level,reason});
  }
  return issues;
}
function modelCompatibilityNote(){
  const issues=compatibilityIssues();
  return issues.length?issues.map(i=>(i.level==='risk'?'兼容风险：':'兼容性未确认：')+i.name+'（'+i.base+'）→ '+i.model+'。'+i.reason).join('\n'):'未发现已知的 LoRA 底模冲突；实际效果仍取决于训练与使用参数。';
}
function renderCompatibilityNotice(){
  const root=$('#modelCompatibility');
  if(!root)return;
  const issues=compatibilityIssues();
  root.replaceChildren();
  root.classList.toggle('has-risk',issues.some(i=>i.level==='risk'));
  if(!issues.length){
    root.append(el('p','note','未发现已知的 LoRA 底模冲突。'));
    return;
  }
  root.append(el('b','',issues.some(i=>i.level==='risk')?'⚠ 发现 LoRA 兼容风险':'ⓘ LoRA 兼容性未确认'));
  for(const i of issues){
    const item=el('p');
    item.append(el('strong','',i.name),el('span','', '\nLoRA 底模：'+i.base+'；当前基础模型：'+i.model+'\n'+i.reason));
    root.append(item);
  }
}
async function confirmCompatibility(force=false){
  const risks=compatibilityIssues().filter(i=>i.level==='risk');
  if(!risks.length)return true;
  const riskKey=JSON.stringify(risks.map(i=>[i.name,i.model,i.base]).sort()),muted=stored('studio-risk-muted-v1',{});
  if(!force&&Number(muted[riskKey])>Date.now())return true;
  let d=$('#compatibilityDialog');
  if(!d){
    d=el('dialog');
    d.id='compatibilityDialog';
    d.setAttribute('aria-label','LoRA 兼容风险提醒');
    document.body.append(d);
  }
  d.replaceChildren(el('h2','','LoRA 兼容风险提醒'),el('p','','以下组合可能影响出图效果，建议返回选择匹配底模的 LoRA。'));
  for(const i of risks)d.append(el('p','compatibility-dialog-item',i.name+'\nLoRA 底模：'+i.base+'\n当前基础模型：'+i.model+'\n'+i.reason));
  const row=el('div','actions wrap'),back=el('button','','返回调整'),proceed=el('button','primary','无视风险继续尝试');
  back.type=proceed.type='button';
  back.onclick=()=>d.close('cancel');
  const muteLabel=el('label','check'),mute=el('input');
  mute.type='checkbox';
  muteLabel.append(mute,'7 天内不再提醒当前组合');
  proceed.onclick=()=>{
    if(mute.checked){
      const saved=stored('studio-risk-muted-v1',{});
      saved[riskKey]=Date.now()+7*86400000;
      localStorage.setItem('studio-risk-muted-v1',JSON.stringify(saved));
    }
    d.close('continue');
  };
  const choose=el('button','','重新选择 LoRA');
  choose.type='button';
  choose.onclick=()=>{
    d.close('choose');
  };
  const switchModel=el('button','','一键切换推荐底模');
  switchModel.type='button';
  const proposals=[];
  let possible=true;
  for(const risk of risks){
    const node=bridge.app.graph.getNodeById(risk.node),seen=new Set();
    let parent=node;
    while(parent&&!seen.has(parent.id)&&!parent.widgets?.some(w=>w.name==='ckpt_name')){
      seen.add(parent.id);
      const input=parent.inputs?.find(i=>i.name==='model'),link=bridge.app.graph.links?.[input?.link];
      parent=link&&bridge.app.graph.getNodeById(link.origin_id);
    }
    const widget=parent?.widgets?.find(w=>w.name==='ckpt_name'),family=compatibilityFamily(risk.base),values=widget?.options?.values;
    const candidates=Array.isArray(values)?values.filter(name=>compatibilityFamily(name)===family):[];
    if(!widget||!candidates.length){
      possible=false;
      break;
    }
    const selected=candidates.includes(widget.value)?widget.value:candidates[0];
    if(proposals.some(p=>p.node===parent&&p.value!==selected)){
      possible=false;
      break;
    }
    proposals.push({node:parent,widget,value:selected});
  }
  if(possible){
    const originals=proposals.map(p=>[p.widget,p.widget.value]);
    try{
      for(const p of proposals)p.widget.value=p.value;
      if(compatibilityIssues().some(i=>i.level==='risk'))possible=false;
    }finally{
      for(const [w,v]of originals)w.value=v;
    }
  }
  const info=el('p','note',possible?'推荐本地底模：'+[...new Set(proposals.map(p=>p.value))].join('、')+'。按训练体系匹配，实际效果需尝试。':'本地没有可同时匹配这些 LoRA 的已确认底模。请更换 LoRA，或无视风险继续尝试。');
  switchModel.disabled=!possible;
  switchModel.onclick=()=>{
    for(const p of proposals)update(p.node,p.widget,p.value);
    d.close('switched');
  };
  row.append(back,switchModel,choose,proceed);
  d.append(info,muteLabel,row);
  return await new Promise(resolve=>{
    d.returnValue='cancel';
    d.onclose=()=>{
      const action=d.returnValue;
      resolve(action==='continue');
      if(action==='switched'){
        render();
        remember();
        message('已切换推荐底模，请核对后再次开始生成。');
      }
      if(action==='choose')setTimeout(()=>openLoraLibrary().catch(e=>message(e.message,true)),0);
    };
    d.showModal();
    back.focus();
  });
}
function performanceChanges(){
  const nodes=bridge.app.graph._nodes.filter(n=>n.mode!==2&&n.mode!==4), changes=[];
  const noob=nodes.some(n=>(n.widgets||[]).some(w=>w.name==='ckpt_name'&&/noobai.*(?:v?1[._]0)/i.test(w.value)&&!/vpred/i.test(w.value)));
  if(!noob)return changes;
  const change=(n,w,value)=>{
    if(w&&value!==w.value)changes.push({id:n.id,name:w.name,before:w.value,after:value});
  };
  for(const n of nodes){
    const widget=name=>n.widgets?.find(w=>w.name===name);
    if(n.type==='KSampler'&&widget('sampler_name')?.value==='euler_ancestral'&&widget('scheduler')?.value==='normal'){
      const steps=widget('steps'),denoise=Number(widget('denoise')?.value);
      if(denoise===1&&Number(steps?.value)===32)change(n,steps,28);
      const input=n.inputs?.find(i=>i.name==='latent_image'),link=bridge.app.graph.links?.[input?.link],source=link&&bridge.app.graph.getNodeById(link.origin_id);
      if(source?.type==='LatentUpscaleBy'&&Number(source.widgets?.find(w=>w.name==='scale_by')?.value)===1.25&&denoise===0.45&&Number(steps?.value)===20)change(n,steps,14);
    }
    if(/CLIPTextEncode/.test(n.type)&&widget('text')){
      const w=widget('text'),existing=new Set(splitTags(w.value).map(conflictTagKey));
      const wanted=isNegative(n)?['lowres','blurry']:['masterpiece','best quality','highres'];
      const missing=wanted.filter(t=>!existing.has(t)&&!new RegExp('(?:^|[\\s,(])'+t+'(?=[\\s,:)]|$)','i').test(w.value)&&!suppressedPromptTags.some(v=>conflictTagKey(v)===t));
      if(missing.length)change(n,w,isNegative(n)?w.value+(w.value.trim()?', ':'')+missing.join(', '):missing.join(', ')+(w.value.trim()?', ':'')+w.value);
    }
  }
  return changes;
}
function renderPerformanceTools(){
  let panel=$('#performanceTools');
  if(!panel){
    panel=el('details','setting-group');
    panel.id='performanceTools';
    $('#generateCard').prepend(panel);
  }
  panel.replaceChildren(el('summary','','速度与清晰度优化'));
  panel.append(el('p','note','NoobAI 1.0 本机均衡设置：首轮 32 → 28 步，1.25 倍高清重绘 20 → 14 步；保留尺寸与重绘幅度。仅匹配这些默认值时调整。减少采样可能改变细节，可随时恢复。补充画质标签，不修改角色、服装和画风。'));
  const row=el('div','actions wrap'),apply=el('button','','应用优化'),restore=el('button','','撤销本次优化');
  apply.type=restore.type='button';
  const backupKey='studio-performance-backups-v1',backups=stored(backupKey,{});
  restore.disabled=!backups[current]?.length;
  apply.onclick=()=>{
    if(busy)return;
    const changes=performanceChanges();
    if(!changes.length){
      message('没有需要调整的默认参数：仅支持 NoobAI 1.0 普通版本，且不会覆盖自定义采样设置。');
      return;
    }
    const backups=stored(backupKey,{}),previous=backups[current]||[];
    for(const c of changes){
      const old=previous.find(v=>v.id===c.id&&v.name===c.name);
      if(old)old.after=c.after;
      else previous.push(c);
    }
    backups[current]=previous;
    localStorage.setItem(backupKey,JSON.stringify(backups));
    for(const c of changes){
      const n=bridge.app.graph.getNodeById(c.id),w=n.widgets.find(w=>w.name===c.name);
      update(n,w,c.after);
    }
    render();
    remember();
    message('已应用速度与画质优化，分辨率保持不变；可在此撤销。');
  };
  restore.onclick=()=>{
    if(busy)return;
    const backups=stored(backupKey,{}),remaining=[];
    for(const c of backups[current]||[]){
      const n=bridge.app.graph.getNodeById(c.id),w=n?.widgets?.find(w=>w.name===c.name);
      if(w?.value===c.after)update(n,w,c.before);
      else remaining.push(c);
    }
    if(remaining.length)backups[current]=remaining;
    else delete backups[current];
    localStorage.setItem(backupKey,JSON.stringify(backups));
    render();
    remember();
    message(remaining.length?'已恢复未被手动修改的项目；后来编辑过的内容予以保留。':'已恢复优化前的参数和提示词。');
  };
  row.append(apply,restore);
  panel.append(row,el('p','note',modelCompatibilityNote()));
}

function openUsageGuide(){
  let d=$('#usageGuide');
  if(!d){
    d=el('dialog');
    d.id='usageGuide';
    d.setAttribute('aria-label','小满工作台使用指南');
    document.body.append(d);
  }
  d.replaceChildren();
  let step=0;
  const pages=[['从一个工作流开始','在左侧选择文生图或 LoRA 文生图。切换工作流时会保存各自草稿；准备好后可用顶部“保存工作流”长期保留。'],['选对模型与 LoRA','打开“基础模型与 LoRA”。“本地 LoRA / 快捷删除”里可以按训练底模和名称筛选；“匹配当前底模”只列出已知同体系的模型。联网搜索结果也会显示兼容提醒。'],['找到推荐底模按钮','在“基础模型与 LoRA”板块底部，点击“✦ 推荐底模 / 一键切换”。出现冲突时可切换本地推荐底模；没有合适模型会明确提示，也可重选 LoRA 或继续尝试。生成前的风险弹窗提供“7 天内不再提醒当前组合”。'],['把想法变成提示词','输入中文想法，勾选允许补充的细节，点击“整理提示词”。核对正向、负向以及角色和服装设定；点击右侧中文标签可定位左侧对应英文。整理与生成是两个独立步骤。'],['生成、保存与再次查阅','点击“开始生成”，作品出现在右侧。保存位置可在页面内调整，满意的提示词可保存为方案。以后点击右上角“使用指南”随时重看本教程。']];
  const draw=()=>{
    d.replaceChildren();
    const head=el('div','section-heading'),close=el('button','','稍后再看');
    close.onclick=()=>d.close();
    head.append(el('span','pill','小满 · 入门指南'),close);
    d.append(head,el('p','note','第 '+(step+1)+' / '+pages.length+' 步'),el('h2','',pages[step][0]),el('p','guide-copy',pages[step][1]));
    const nav=el('div','actions wrap'),prev=el('button','','上一步'),next=el('button','primary',step===pages.length-1?'开始创作':'下一步');
    prev.disabled=step===0;
    prev.onclick=()=>{
      step--;
      draw();
    };
    next.onclick=()=>{
      if(step===pages.length-1)d.close();
      else{
        step++;
        draw();
      }
    };
    nav.append(prev,next);
    d.append(nav,el('p','note','随时从右上角“使用指南”重新打开。'));
  };
  draw();
  d.onclose=()=>localStorage.setItem('studio-guide-seen-v1','true');
  d.showModal();
}
$('#openUsageGuide').onclick=openUsageGuide;

const characterThemes=[
{id:'closure',name:'可露希尔',title:'赤脉都市',subtitle:'霓虹信号 · 工程终端',mark:'01 / RHODES CIRCUIT',description:'赤红与炭黑，冷蓝信号线，利落的终端边框。'},
{id:'surtr',name:'史尔特尔',title:'鎏金圣焰',subtitle:'余烬之上 · 金色回响',mark:'02 / GOLDEN EMBER',description:'象牙白与熔金，温暖的余烬色按钮，庄重的几何轮廓。'},
{id:'lemuen',name:'蕾缪安',title:'星夜圣歌',subtitle:'静谧星穹 · 烛光序曲',mark:'03 / NOCTURNE',description:'深蓝、玫瑰与古铜金，星图纹理，柔和的拱形画框。'},
{id:'pramanix',name:'圣聆初雪',title:'银月星海',subtitle:'银铃轻响 · 雪境星辉',mark:'04 / SILVER CHIMES',description:'冰蓝、银白与烟紫，轻盈的圆角，细腻的星辉光晕。'},
{id:'shu',name:'黍',title:'金蓝水墨',subtitle:'山川有序 · 岁时成章',mark:'05 / RIVER & GRAIN',description:'米纸底色、靛蓝与穗金，水波线条与卷轴式分隔。'}
];
function themeImage(id){
  return '/view?'+new URLSearchParams({filename:id+'.jpg',subfolder:'studio-themes',type:'input'});
}
function applyCharacterTheme(id){
  const theme=characterThemes.find(t=>t.id===id)||characterThemes[0];
  document.documentElement.dataset.characterTheme=theme.id;
  localStorage.setItem('studio-character-theme-v1',JSON.stringify(theme.id));
  let hero=$('#characterHero');
  if(!hero){
    hero=el('section','character-hero');
    hero.id='characterHero';
    document.querySelector('.intro').after(hero);
  }
  hero.replaceChildren();
  const text=el('div','character-hero-copy'),eyebrow=el('span','character-eyebrow',theme.mark),heading=el('h2','',theme.name),title=el('p','character-theme-title',theme.title),sub=el('p','character-subtitle',theme.subtitle),change=el('button','character-change','切换角色外观 ↗');
  change.onclick=openCharacterThemes;
  text.append(eyebrow,heading,title,sub,change);
  const art=el('div','character-art'),img=el('img');
  // Artwork is not part of the project; users add their own pictures (see README).
  hero.classList.remove('art-missing');
  img.onerror=()=>hero.classList.add('art-missing');
  img.src=themeImage(theme.id);
  img.alt=theme.name+' · 本机自备图片';
  art.append(img);
  hero.append(text,art);
  const toggle=el('button','character-art-toggle',stored('studio-character-art-hidden',false)?'展开立绘':'收起立绘');
  toggle.type='button';
  const paint=()=>{
    const hidden=stored('studio-character-art-hidden',false);
    hero.classList.toggle('art-hidden',hidden);
    toggle.textContent=hidden?'展开立绘':'收起立绘';
    toggle.setAttribute('aria-expanded',String(!hidden));
  };
  toggle.onclick=()=>{
    localStorage.setItem('studio-character-art-hidden',JSON.stringify(!stored('studio-character-art-hidden',false)));
    paint();
  };
  hero.append(toggle);
  paint();
  $('#openCharacterThemes').textContent='◈ '+theme.name+' · 外观';
  $('#openCharacterThemes').setAttribute('aria-label','角色外观：'+theme.name);
}
function openCharacterThemes(){
  let dialog=$('#characterThemesDialog');
  if(!dialog){
    dialog=el('dialog');
    dialog.id='characterThemesDialog';
    dialog.setAttribute('aria-label','角色外观');
    document.body.append(dialog);
  }
  dialog.replaceChildren();
  const head=el('div','section-heading'),close=el('button','','关闭');
  close.onclick=()=>dialog.close();
  head.append(el('h2','','选择你的创作席位'),close);
  dialog.append(head,el('p','note','五位角色，五种工作台氛围。外观选择自动记住；生成参数、工作流和提示词保持各自设置。'));
  const grid=el('div','character-theme-grid');
  for(const theme of characterThemes){
    const card=el('button','character-theme-choice');
    card.type='button';
    card.dataset.theme=theme.id;
    card.setAttribute('aria-label','切换到'+theme.name+'主题');
    card.setAttribute('aria-pressed',String(document.documentElement.dataset.characterTheme===theme.id));
    const art=el('img');
    art.onerror=()=>art.remove();
    art.src=themeImage(theme.id);
    art.alt=theme.name;
    card.append(art,el('small','',theme.mark),el('b','',theme.name+' · '+theme.title),el('span','',theme.description));
    card.onclick=()=>{
      applyCharacterTheme(theme.id);
      dialog.close();
      message('已切换为'+theme.name+'「'+theme.title+'」主题。');
    };
    grid.append(card);
  }
  dialog.append(grid);
  dialog.showModal();
}
$('#openCharacterThemes').onclick=openCharacterThemes;
applyCharacterTheme(stored('studio-character-theme-v1','closure'));
