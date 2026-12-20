/* Novel Agent console — modernized UI logic. */
"use strict";

const CH = Object.freeze({
  PENDING:    {label:"排队中",    icon:"⏳", cls:"b-PENDING",    busy:true},
  PLANNING:   {label:"大纲设计中", icon:"🧭", cls:"b-PLANNING",   busy:true},
  GENERATING: {label:"正文撰写中", icon:"✍️", cls:"b-GENERATING", busy:true},
  REVIEWING:  {label:"审查中",    icon:"🔍", cls:"b-REVIEWING",  busy:true},
  DRAFT_READY:{label:"已批准",  icon:"📄", cls:"b-DRAFT_READY",busy:false},
  WAITING_APPROVAL:{label:"待批准",icon:"⏳", cls:"b-WAITING_APPROVAL",busy:false},
  EXPORTED:   {label:"已导出",    icon:"📦", cls:"b-EXPORTED",   busy:false},
  PUBLISHED_MANUALLY:{label:"已发布",icon:"🚀",cls:"b-PUBLISHED_MANUALLY",busy:false},
  FAILED:     {label:"失败",      icon:"✖️", cls:"b-FAILED",     busy:false},
  CANCELLED:  {label:"已取消",    icon:"⊘",  cls:"b-CANCELLED",  busy:false}
});
const JB = Object.freeze({
  PENDING:   {label:"排队中", icon:"⏳", cls:"b-PENDING",  busy:true},
  RUNNING:   {label:"运行中", icon:"▶️", cls:"b-RUNNING",  busy:true},
  SUCCEEDED: {label:"成功",   icon:"✅", cls:"b-SUCCEEDED",busy:false},
  FAILED:    {label:"失败",   icon:"✖️", cls:"b-FAILED",   busy:false},
  CANCELLED: {label:"已取消", icon:"⊘",  cls:"b-CANCELLED",busy:false}
});
const STAGE_LABELS = {outline:"大纲设计", chapter:"正文撰写", polish:"润色"};
const STAGE_ICONS  = {outline:"🧭", chapter:"✍️", polish:"✨"};

const CODES = {
  missing_title:{t:"缺少章节标题",bad:1},
  missing_content:{t:"正文为空",bad:1},
  paragraph_format:{t:"段落格式不符合要求",bad:0},
  word_count_out_of_range:{t:"字数不在设定区间",bad:0},
  repeated_sentences:{t:"出现重复句子",bad:1},
  recent_chapter_overlap:{t:"与最近章节内容重复",bad:1},
  missing_chapter_goal:{t:"缺少本章目标",bad:1},
  goal_not_completed:{t:"本章目标未完成",bad:1},
  invalid_structured_output:{t:"模型输出无法解析为结构化章节",bad:1},
  chapter_is_terminal:{t:"已发布/已取消的章节正文不可再修改",bad:1},
  chapter_already_published:{t:"章节已人工发布，不可回滚或重写",bad:1},
  chapter_busy:{t:"该章节正在生成中，请稍候或先取消任务",bad:1}
};
function codeMsg(c){
  c=String(c);
  if(c.indexOf(":")>=0){
    const k=c.split(":")[0], v=c.slice(k.length+1);
    if(k==="unauthorized_world_rule")return "使用了未登记的世界规则："+v;
    if(k==="timeline_event_redefinition")return "重定义既有时间线事件："+v;
    if(k==="foreshadowing_not_open")return "回收了尚未埋下的伏笔："+v;
    if(k==="forbidden_content")return "命中禁止内容："+v;
    if(k==="unregistered_character")return "出现未登记角色（建议补充）："+v;
  }
  return (CODES[c]&&CODES[c].t)||c;
}
function flattenError(text){
  if(!text)return text||"";
  const s=String(text).trim();
  try{const v=JSON.parse(s);if(Array.isArray(v))return v.map(codeMsg).join("；");}catch(_){}
  return s;
}
function explainError(text){
  if(!text)return null;
  const t=String(text);
  if(/DEEPSEEK_API_KEY is not configured/.test(t))
    return {kind:"config",title:"缺少 DeepSeek API Key",message:"服务端读不到 DEEPSEEK_API_KEY（当前 .env 中该值为空）。",fix:"1) 编辑项目根目录的 .env，填入真实密钥；2) 保存后重启 server 与 worker 两个进程。",hint:"DEEPSEEK_API_KEY 不入库，只从进程环境变量读取。"};
  if(/DEEPSEEK_API_KEY has surrounding whitespace/.test(t))
    return {kind:"config",title:"DEEPSEEK_API_KEY 首尾包含空格",fix:"去掉前后空格与引号后重启进程。"};
  if(/DEEPSEEK_BASE_URL is not configured/.test(t))
    return {kind:"config",title:"缺少 DEEPSEEK_BASE_URL",fix:"在 .env 中加入 DEEPSEEK_BASE_URL=https://api.deepseek.com 后重启进程。"};
  if(/DEEPSEEK_MODEL is not configured/.test(t))
    return {kind:"config",title:"缺少 DEEPSEEK_MODEL",fix:"在 .env 中设置 DEEPSEEK_MODEL 后重启进程。"};
  if(/DeepSeek HTTP 401|http_401/.test(t))
    return {kind:"config",title:"DeepSeek 鉴权失败（HTTP 401）",fix:"核对 .env 中的 DEEPSEEK_API_KEY 后重启进程。"};
  if(/DeepSeek HTTP 429|http_429/.test(t))
    return {kind:"http",title:"触发限流（HTTP 429）",fix:"稍等片刻再重试；若持续出现请检查账号余额/额度。"};
  if(/DeepSeek HTTP 400|http_400/.test(t))
    return {kind:"http",title:"请求被拒绝（HTTP 400）",fix:"尝试切换模型或检查配置后重试。"};
  if(/DeepSeek HTTP 404|http_404/.test(t))
    return {kind:"http",title:"接口或模型不存在（HTTP 404）",fix:"核对 DEEPSEEK_BASE_URL 与 DEEPSEEK_MODEL。"};
  if(/DNS/.test(t))return {kind:"http",title:"无法解析 DeepSeek 域名（DNS）",fix:"检查网络/代理后重试。"};
  if(/TLS/.test(t))return {kind:"http",title:"TLS 证书校验失败",fix:"若使用自定义代理/证书，请配置 DEEPSEEK_CA_BUNDLE。"};
  if(/TCP connection failure|connection timeout|first byte timeout/.test(t))
    return {kind:"http",title:"无法连接 DeepSeek（网络）",fix:"检查网络、防火墙或代理后重试。"};
  if(/timeout|timed out/.test(t))return {kind:"http",title:"请求超时",fix:"可调大 NOVEL_REQUEST_TIMEOUT 后重试。"};
  if(/stream interrupted|empty message\.content|missing message\.content/.test(t))
    return {kind:"other",title:"模型返回内容异常",fix:"点击「重试」再次生成。"};
  if(/output_truncated|max_tokens/.test(t))
    return {kind:"http",title:"输出被截断",fix:"可调大 NOVEL_MAX_CHAPTER_TOKENS 后重试。"};
  if(/novel_is_paused|novel_paused/.test(t))
    return {kind:"http",title:"小说当前处于暂停状态",fix:"点击「继续写作」恢复后重试。"};
  return null;
}
/* ---------------- helpers ---------------- */
function $(id){return document.getElementById(id);}
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function fmtNum(n){return (n==null?0:n).toLocaleString("zh-CN");}
function timeAgo(iso){
  if(!iso)return"—";
  const d=new Date(iso); if(isNaN(d))return"—";
  const s=(Date.now()-d.getTime())/1000;
  if(s<0)return "刚刚"; if(s<60)return Math.floor(s)+" 秒前";
  if(s<3600)return Math.floor(s/60)+" 分钟前"; if(s<86400)return Math.floor(s/3600)+" 小时前";
  if(s<86400*30)return Math.floor(s/86400)+" 天前";
  return d.toLocaleDateString("zh-CN",{year:"numeric",month:"2-digit",day:"2-digit"});
}

/* ---------------- toast & banner ---------------- */
function toast(msg,kind){
  kind=kind||"info";
  const el=document.createElement("div");
  el.className="toast "+kind;
  const icons={ok:"✅",info:"ℹ️",warn:"⚠️",err:"❌"};
  el.innerHTML='<span>'+(icons[kind]||"ℹ️")+'</span><div class="t-msg"></div><button class="t-close">✕</button>';
  el.querySelector(".t-msg").textContent=msg;
  el.querySelector(".t-close").onclick=function(){el.remove();};
  $("toasts").appendChild(el);
  while($("toasts").children.length>5)$("toasts").firstChild.remove();
  setTimeout(function(){el.style.opacity="0";el.style.transition="opacity .3s";setTimeout(function(){el.remove();},320);},5600);
}
let bannerDismissed=false;
function setBanner(ex){
  const box=$("banner");
  if(!ex||bannerDismissed){box.hidden=true;box.innerHTML="";return;}
  const kind=ex.kind||"other";
  box.hidden=false; box.className="banner kind-"+kind;
  box.innerHTML='<div class="b-icon">'+(kind==="config"?"🔧":kind==="offline"?"📴":"⚠️")+'</div>'+
    '<div class="b-body"><div class="b-title">'+esc(ex.title)+'</div>'+
    (ex.message?'<div class="b-msg">'+esc(ex.message)+'</div>':'')+
    (ex.fix?'<div class="b-fix"><div style="font-weight:700;margin-bottom:6px">🔧 如何修复</div><code>'+esc(ex.fix).replace(/\n/g,"<br>")+'</code></div>':'')+
    (ex.hint?'<div style="margin-top:6px;font-size:12.5px;color:var(--faint)">'+esc(ex.hint)+'</div>':'')+
    '</div><button class="b-close" title="知道了">✕</button>';
  box.querySelector(".b-close").onclick=function(){bannerDismissed=true;box.hidden=true;};
}
function resetBanner(){bannerDismissed=false;}
function setConn(ok){
  const pill=$("connPill");
  if(ok){pill.innerHTML='<span class="dot"></span> 服务已连接';pill.classList.remove("bad");pill.classList.add("ok");}
  else{pill.innerHTML='<span class="dot off"></span> 无法连接';pill.classList.remove("ok");pill.classList.add("bad");}
}

/* ---------------- http ---------------- */
try{localStorage.removeItem("novelAuthToken");}catch(_){}
function token(){
  try{return (sessionStorage.getItem("novelAuthToken")||"").trim();}catch(_){return "";}
}
async function request(u,o){
  o=o||{};
  const headers=Object.assign({},o.headers||{});
  const t=token();
  if(t&&!headers["Authorization"])headers["Authorization"]="Bearer "+t;
  if(o.body!==undefined&&!headers["Content-Type"])headers["Content-Type"]="application/json";
  if(!u.startsWith("/api/"))throw new Error("请使用本站 API 路径");
  const opts=Object.assign({},o,{headers,mode:"same-origin",redirect:"error",cache:"no-store"});
  let r;try{r=await fetch(u,opts);}catch(e){const er=new Error("无法连接本地服务端（"+e.message+"）");er.network=true;throw er;}
  let data=null;try{data=await r.json();}catch(_){}
  if(!r.ok){const e=new Error((data&&(data.message||data.code))||("HTTP "+r.status));e.status=r.status;e.data=data||{};throw e;}
  return {status:r.status,data:data};
}
async function api(u,o){return (await request(u,o)).data;}

/* ---------------- state ---------------- */
const state={
  novels:[],novel:null,chapters:[],jobs:[],usage:[],run:null,
  sig:"",active:false,busy:false,bibleDirty:false,selected:null,
  streaming:{active:false,chapter:0,chars:0},
  reveal:{chapter:0,full:null,shown:0},revealTimer:null,
  ev:{novelId:"",since:0,sinceAt:"",ctrl:null},refreshPending:false,
  detail:{id:"",chapter:null},searchHits:null,searchToken:0,
  /* Declared here (instead of appearing on first assignment) so the UI state
     shape is self-documenting and never reads an undeclared key. */
  bibleForm:false,chapterQuery:"",expandChapter:null,readerExpand:false
};

/* ---------------- chapter accessors ----------------
   The chapter LIST is polled with ?light=1 (no prose bodies) so a long novel
   does not re-send the whole book on every 1.5s tick. The body of the chapter
   the user actually opened is fetched once through GET /api/chapters/<id> and
   cached in state.detail. */
function lightOf(cid){
  if(!cid)return null;
  return state.chapters.find(function(x){return x.id===cid;})||null;
}
function detailFor(cid){
  const cached=state.detail.chapter;
  if(!cached||state.detail.id!==cid)return null;
  const known=lightOf(cid);
  // The polled list is the source of truth for metadata, so the cached body is
  // dropped as soon as the row changed (edit/regenerate/review) — otherwise the
  // reader would keep showing a stale body forever.
  if(known&&known.updated_at!==cached.updated_at)return null;
  return cached;
}
function chapterOf(cid){
  return detailFor(cid)||lightOf(cid);
}
function hasBody(c){return !!(c&&((c.content!==undefined&&c.content!=="")||(c.content_length||0)>0));}
function contentLen(c){
  if(!c)return 0;
  if(c.content)return c.content.length;
  return c.content_length||0;
}
async function ensureDetail(cid){
  if(!cid)return null;
  const cached=detailFor(cid);
  if(cached)return cached;
  try{
    const full=await api("/api/chapters/"+cid);
    if(!full||full.id!==cid||full.novel_id!==state.novel?.id||state.selected!==cid)return null;
    full.content_length=(full.content||"").length;
    state.detail={id:cid,chapter:full};
    const idx=state.chapters.findIndex(function(x){return x.id===cid;});
    if(idx>=0)state.chapters[idx]=full;
    if(state.selected===cid)renderReader();
    return full;
  }catch(e){
    return null; // transient; the next poll/render retries
  }
}

/* ---------------- flow config ---------------- */
function flowMode(){
  const r=document.querySelector('input[name=flow]:checked');
  return r?r.value:"compose";
}
function flowLabel(){
  if(flowMode()==="compose")return "单次合成";
  if(flowMode()==="polish")return "大纲 → 正文 → 润色";
  return "大纲 → 正文";
}
function flowConfig(){
  const mode=flowMode();
  const stages = mode==="compose" ? [] : (mode==="polish" ? ["outline","chapter","polish"] : ["outline","chapter"]);
  const cfg={};
  if(stages.length)cfg.stages=stages;
  const tw=parseInt($("targetWords").value,10);
  if(tw>0)cfg.targetWords=tw;
  return Object.keys(cfg).length?cfg:null;
}
/* ---------------- live event stream (SSE) & typewriter ---------------- */
function eventAuthHeaders(){
  const h={};
  const t=token();
  if(t)h.Authorization="Bearer "+t;
  return h;
}
function stopEventStream(){
  if(state.ev.ctrl){state.ev.ctrl.abort();state.ev.ctrl=null;}
  state.ev.novelId="";
}
function ensureEventStream(){
  const nid=state.novel?state.novel.id:"";
  if(state.ev.ctrl&&state.ev.novelId!==nid)stopEventStream();
  if(!nid)return;
  if(state.ev.ctrl)return; // already connected
  state.ev.novelId=nid;
  const ctrl=new AbortController();
  state.ev.ctrl=ctrl;
  (async function(){
    try{
      const url="/api/events?novel_id="+encodeURIComponent(nid)+"&since="+(state.ev.since||0)
        +"&tail=100&since_at="+encodeURIComponent(state.ev.sinceAt||"");
      const resp=await fetch(url,{headers:eventAuthHeaders(),signal:ctrl.signal,mode:"same-origin",redirect:"error",cache:"no-store"});
      if(!resp.ok||!resp.body)throw new Error("events HTTP "+resp.status);
      if(ctrl.signal.aborted||state.ev.ctrl!==ctrl||state.novel?.id!==nid)return;
      const reset=resp.headers.get("X-Event-Reset");
      if(reset!==null){
        const cursor=Number(reset);
        if(!reset.trim()||!Number.isSafeInteger(cursor)||cursor<0){ctrl.abort();return;}
        state.ev.since=cursor;
        state.ev.sinceAt="";
        stopRevealTicker();
        state.streaming={active:false,chapter:0,chars:0};
        state.reveal={chapter:0,full:null,shown:0};
        state.detail={id:"",chapter:null};
        scheduleRefresh();
      }
      const reader=resp.body.getReader();
      const dec=new TextDecoder();
      let buf="";
      for(;;){
        const {done,value}=await reader.read();
        if(done||ctrl.signal.aborted||state.ev.ctrl!==ctrl)break;
        buf+=dec.decode(value,{stream:true});
        let i;
        while((i=buf.indexOf("\n\n"))>=0){
          const frame=buf.slice(0,i);
          buf=buf.slice(i+2);
          if(frame.indexOf("data:")===0){
            const data=frame.slice(5).trim();
            if(data){try{handleEvent(JSON.parse(data));}catch(_){/* ignore bad frame */}}
          }
        }
      }
    }catch(e){
      // aborted (token/novel switch) or dropped connection — reopened by next refresh
    }finally{
      if(state.ev.ctrl===ctrl)state.ev.ctrl=null;
    }
  })();
}
function scheduleRefresh(){
  if(state.refreshPending)return;
  state.refreshPending=true;
  setTimeout(function(){state.refreshPending=false;refresh(true);},200);
}
function handleEvent(ev){
  if(!ev||!ev.id||ev.id<=state.ev.since||!state.novel)return;
  if(ev.novel_id&&ev.novel_id!==state.novel.id)return;
  state.ev.since=Math.max(state.ev.since||0,ev.id);
  state.ev.sinceAt=typeof ev.created_at==="string"?ev.created_at:"";
  const p=ev.payload||{};
  if(ev.type==="llm.delta"||ev.type==="llm.text"){
    const id=JSON.stringify([p.chapter,p.job_id,p.generation,p.attempt]);
    if(state.streaming.id!==id){
      stopRevealTicker();
      state.streaming={id,active:false,chapter:p.chapter,chars:0};
      state.reveal={chapter:0,full:null,shown:0};
    }
  }
  if(ev.type==="llm.delta"){
    state.streaming.active=true;
    state.streaming.chapter=p.chapter||state.streaming.chapter;
    state.streaming.chars+=(p.text||"").length;
  }else if(ev.type==="llm.text"){
    if(p.chapter&&p.text)startReveal(p.chapter,p.text);
  }else if(ev.type==="chapter.ready"){
    state.streaming.active=false;
    scheduleRefresh();
  }else if(ev.type==="agent.stage"||ev.type==="agent.run"||
           ev.type==="chapter.status"||ev.type==="checkpoint.saved"){
    scheduleRefresh();
  }
}
function revealActive(chapter){
  const r=state.reveal;
  return !!(r&&r.full!==null&&r.chapter===chapter&&r.shown<r.full.length);
}
function startReveal(chapter,text){
  if(state.reveal.full!==null&&state.reveal.chapter===chapter)return; // already typing
  state.reveal={chapter:chapter,full:text,shown:0};
  ensureRevealTicker();
  renderReader();
}
function ensureRevealTicker(){
  if(state.revealTimer)return;
  state.revealTimer=setInterval(revealTick,24);
}
function revealTick(){
  const r=state.reveal;
  if(!r||r.full==null){stopRevealTicker();return;}
  if(r.shown<r.full.length){
    r.shown=Math.min(r.full.length,r.shown+8);
    const el=$("liveProse");
    if(el)el.textContent=r.full.slice(0,r.shown);
    return;
  }
  state.reveal={chapter:0,full:null,shown:0};
  stopRevealTicker();
  renderReader(); // switch to normal paragraph layout
}
function stopRevealTicker(){
  if(state.revealTimer){clearInterval(state.revealTimer);state.revealTimer=null;}
}

/* ---------------- rendering ---------------- */
function hasActive(){
  return state.chapters.some(function(c){return CH[c.status]&&CH[c.status].busy;}) ||
         state.jobs.some(function(j){return JB[j.status]&&JB[j.status].busy;});
}
function signature(){
  const ns=state.novels.map(function(n){return [n.id,n.title,n.current_chapter,n.paused,n.story_bible_version].join("|");}).join(";");
  const cs=state.chapters.map(function(c){return [c.number,c.status,c.title||"",contentLen(c),(c.review&&c.review.score)||"",(c.review&&c.review.passed)?"1":"0",c.updated_at].join("|");}).join(";");
  const js=state.jobs.map(function(j){return [j.chapter_number,j.kind,j.status,j.attempts,j.updated_at].join("|");}).join(";");
  const rs=state.run?[state.run.status,state.run.current_stage||"",(state.run.stagesDetail||[]).map(function(s){return s.stage+s.state;}).join(",")].join("|"):"";
  return ns+"#"+cs+"#"+js+"#"+rs;
}
function renderAll(){
  renderNovelStats();
  renderChapterHint();
  renderChapterList();
  renderTimeline();
  renderJobs();
  renderUsage();
  renderBible();
  renderReader();
}
function renderNovelStats(){
  const box=$("novelStats");
  const n=state.novel;
  if(!n){box.innerHTML="";return;}
  const paused=!!n.paused;
  const parts=[];
  parts.push('<span class="chip">'+fmtNum(state.chapters.length)+' 章</span>');
  if(n.volume)parts.push('<span class="chip">'+esc(n.volume)+'</span>');
  if(n.genre)parts.push('<span class="chip">'+esc(n.genre)+'</span>');
  if(paused)parts.push('<span class="chip warn">⏸ 已暂停</span>');
  box.innerHTML=parts.join("");
  const bookExport=$("bookExport");
  if(bookExport)bookExport.hidden=!state.chapters.some(function(c){return c.status==="PUBLISHED_MANUALLY"||c.status==="EXPORTED";});
  $("pause").hidden=!n||paused;
  $("resume").hidden=!n||!paused;
}
function renderChapterHint(){
  $("chapterHint").textContent=state.novel?("共 "+state.chapters.length+" 章"):"";
}
function renderChapterList(){
  const box=$("chapterList");
  if(!state.novel){box.innerHTML='<div class="empty">选择小说后显示章节</div>';return;}
  const all=state.chapters.slice().reverse();
  if(!all.length){box.innerHTML='<div class="empty">还没有章节<br><span style="font-size:12px;color:var(--faint)">点击「＋ 生成下一章」开始</span></div>';return;}
  let list=all;
  const q=(state.chapterQuery||"").trim();
  let note="";
  if(q){
    if(state.searchHits&&state.searchHits.query===q){
      // Server-side search result over the WHOLE novel (not just the polled window).
      list=state.searchHits.items.slice().reverse();
      const hit=state.searchHits.items.length;
      note='<div class="list-note">全库搜索「'+esc(q)+'」命中 '+hit+' 章'+
        (hit>=state.searchHits.limit?'（结果上限 '+state.searchHits.limit+' 章，请细化关键词）':'')+'</div>';
    }else{
      list=all.filter(function(c){
        const m=CH[c.status]||{label:c.status};
        const hay=(String(c.number)+" "+(c.title||"")+" "+(m.label||"")).toLowerCase();
        return hay.indexOf(q.toLowerCase())>=0;
      });
    }
    if(!list.length){box.innerHTML=note+'<div class="empty">没有匹配「'+esc(q)+'」的章节</div>';return;}
  }else if(state.chapters.length>=CHAPTER_FETCH_LIMIT){
    note='<div class="list-note">已显示最近 '+state.chapters.length+' 章；输入关键词可全库搜索更早章节</div>';
  }else if(list.length>400){
    note='<div class="list-note">章节较多，已显示最近 400 / '+list.length+' 章（缩小搜索范围可定位更早章节）</div>';
  }
  list=list.slice(0,400);
  box.innerHTML=note+list.map(function(c){
    const m=CH[c.status]||{label:c.status,icon:"•",cls:"b-CANCELLED"};
    const title=c.title||(m.busy?"生成第 "+c.number+" 章…":"（未命名）");
    const active=state.selected===c.id?" active":"";
    return '<div class="ch-item'+active+'" onclick="openChapter(\''+esc(c.id)+'\')">'+
      '<span class="num">'+c.number+'</span>'+
      '<span class="t'+(c.title?"":" untitled")+'">'+esc(title)+'</span>'+
      badge(c.status,m)+'</div>';
  }).join("");
}
function badge(status,m){
  m=m||CH[status]||JB[status];
  const spin=m.busy?'<span class="spin"></span>':'';
  return '<span class="badge '+m.cls+'">'+spin+m.icon+' '+m.label+'</span>';
}

/* ---------------- chapter search (server-side when the window is truncated) ---
   The sidebar polls only the most recent CHAPTER_FETCH_LIMIT chapters. While the
   whole list fits, matching happens instantly in memory; once the window is
   truncated, a debounced request hits the server so search still covers the
   entire novel instead of silently missing older chapters. */
const CHAPTER_FETCH_LIMIT = 500;
let searchTimer=null;
function scheduleChapterSearch(){
  if(searchTimer)clearTimeout(searchTimer);
  const q=(state.chapterQuery||"").trim();
  if(!q||state.chapters.length<CHAPTER_FETCH_LIMIT){state.searchHits=null;return;}
  searchTimer=setTimeout(function(){serverSearchChapters(q);},250);
}
async function serverSearchChapters(q){
  const n=state.novel;
  if(!n)return;
  const token=++state.searchToken;
  const limit=200;
  try{
    const hits=await api("/api/novels/"+n.id+"/chapters?light=1&limit="+limit+"&q="+encodeURIComponent(q));
    if(token!==state.searchToken)return;                       // a newer query won
    if((state.chapterQuery||"").trim()!==q)return;             // the box changed
    state.searchHits={query:q,items:hits||[],limit:limit};
    renderChapterList();
  }catch(e){
    /* keep the local filter result; the next keystroke retries */
  }
}
function renderTimeline(){
  const box=$("timeline");
  if(!state.novel){box.innerHTML='<div class="tl-empty">选择小说后显示 Agent 流水线</div>';return;}
  const run=state.run;
  const active=hasActive();
  if(!run || !run.stages || !run.stages.length){
    if(active){
      box.innerHTML='<div class="tl-item running"><div class="tl-node"><span class="spin"></span></div><div class="tl-body"><div class="tl-title">模型生成中</div><div class="tl-meta">当前模式：'+flowLabel()+'</div></div></div>';
    }else{
      box.innerHTML='<div class="tl-empty">尚未运行多智能体流水线。<br><span style="font-size:12px">当前模式：'+flowLabel()+'</span></div>';
    }
    return;
  }
  const detail={};
  (run.stagesDetail||[]).forEach(function(s){detail[s.stage]=s;});
  const runActive=(run.status==="RUNNING"||run.status==="PENDING");
  box.innerHTML=run.stages.map(function(st){
    const rec=detail[st];
    const stt=rec?rec.state:"PENDING";
    const cls = stt==="DONE"?"done":(stt==="RUNNING"?"running":(stt==="FAILED"?"failed":""));
    let icon = stt==="DONE"?"✓":(stt==="RUNNING"?'<span class="spin"></span>':(stt==="FAILED"?"✕":STAGE_ICONS[st]));
    let meta = rec&&rec.finished_at?("完成于 "+timeAgo(rec.finished_at)):(runActive?"进行中…":"等待中");
    if(stt==="FAILED"&&rec&&rec.error)meta="失败，将重试";
    return '<div class="tl-item '+cls+'"><div class="tl-node">'+icon+'</div><div class="tl-body"><div class="tl-title">'+STAGE_LABELS[st]+'</div><div class="tl-meta">'+meta+'</div></div></div>';
  }).join("");
}
function renderJobs(){
  const box=$("jobs");
  if(!state.novel){box.innerHTML='<div class="empty">选择小说后显示任务</div>';return;}
  if(!state.jobs.length){box.innerHTML='<div class="empty">暂无生成任务</div>';return;}
  box.innerHTML=state.jobs.slice(0,10).map(function(j){
    const m=JB[j.status]||{label:j.status,icon:"•",cls:"b-CANCELLED",busy:false};
    let err="";
    if(j.status==="FAILED"){const ex=explainError(j.error);err='<div class="j-err '+(ex&&ex.kind==="config"?"":"other")+'">'+esc(flattenError(j.error))+'</div>';}
    let actions="";
    if((j.status==="PENDING"||j.status==="RUNNING")&&j.kind==="generate")
      actions='<button class="btn xs" onclick="act(\'/api/jobs/'+esc(j.id)+'/cancel\',\'{}\',\'取消任务\',\'已取消\')">取消</button>';
    if(j.status==="FAILED"&&j.kind==="generate"&&j.novel_id)
      actions='<button class="btn xs danger" onclick="retryChapter(\''+esc(j.novel_id)+'\','+j.chapter_number+')">重试</button>';
    return '<div class="job-row"><div class="j-main">'+
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'+
      '<span class="badge '+m.cls+'">'+m.icon+' '+m.label+'</span>'+
      '<span>第 '+j.chapter_number+' 章 · <span class="j-kind">'+esc(j.kind)+'</span></span></div>'+
      (j.status==="FAILED"?err:'<div class="j-meta">第 '+j.attempts+' 次尝试 · '+esc(timeAgo(j.updated_at))+'</div>')+
      '</div>'+actions+'</div>';
  }).join("");
}
function renderUsage(){
  const box=$("usage");
  if(!state.novel){box.innerHTML='<div class="empty">暂无用量数据</div>';return;}
  if(!state.usage.length){box.innerHTML='<div class="empty">还没有调用记录</div>';return;}
  const list=state.usage;
  let tin=0,tout=0;list.forEach(function(x){tin+=x.input_tokens||0;tout+=x.output_tokens||0;});
  const ok=list.filter(function(x){return x.request_status==="succeeded";}).length;
  const failed=list.length-ok;
  box.innerHTML='<div class="usage-sum">'+
    '<div class="u-box"><div class="v">'+fmtNum(list.length)+'</div><div class="k">总调用</div></div>'+
    '<div class="u-box"><div class="v">'+fmtNum(tin)+'</div><div class="k">输入 tokens</div></div>'+
    '<div class="u-box"><div class="v">'+fmtNum(tout)+'</div><div class="k">输出 tokens</div></div>'+
    '<div class="u-box"><div class="v" style="color:'+(failed?'var(--bad)':'var(--ok)')+'">'+ok+(failed?'<span style="color:var(--bad)"> / '+failed+' 失败</span>':'')+'</div><div class="k">成功 / 失败</div></div>'+
    '</div>'+
    '<div class="tbl-wrap"><table class="tbl"><tr><th>时间</th><th>模型</th><th>输入</th><th>输出</th><th>耗时</th><th>状态</th></tr>'+
    list.slice(0,15).map(function(u){
      const st=u.request_status==="succeeded"?'<span style="color:var(--ok)">成功</span>':'<span style="color:var(--bad)">失败</span>';
      const err=u.request_status!=="succeeded"&&u.error?'<div style="color:var(--bad);font-size:11px">'+esc(flattenError(u.error))+'</div>':"";
      return '<tr><td>'+esc(timeAgo(u.created_at))+'</td><td>'+esc(u.model||"—")+'</td>'+
        '<td class="mono">'+fmtNum(u.input_tokens)+'</td><td class="mono">'+fmtNum(u.output_tokens)+'</td>'+
        '<td class="mono">'+(u.duration_ms?fmtNum(u.duration_ms)+"ms":"—")+'</td><td>'+st+err+'</td></tr>';
    }).join("")+'</table></div>';
}
function renderBibleForm(){
  const wrap=$("bibleFormFields");
  if(!wrap)return;
  let obj={};
  try{obj=JSON.parse($("bible").value||"{}");}catch(e){
    wrap.innerHTML='<div class="bf-note warn">当前 StoryBible 无法解析为 JSON，请切回「📝 JSON」模式修正后再使用表单。</div>';
    return;
  }
  if(!obj||typeof obj!=="object"||Array.isArray(obj)){
    wrap.innerHTML='<div class="bf-note warn">StoryBible 必须是 JSON 对象。</div>';
    return;
  }
  const labels={mainline:"主线",summary:"简介",genre:"分类",styleRules:"风格规则",characters:"角色",worldRules:"世界规则",timeline:"时间线",foreshadowing:"伏笔"};
  const keys=Object.keys(obj);
  let html=keys.length?"":'<div class="bf-note">暂无字段，点下方「＋ 添加字段」开始。</div>';
  keys.forEach(function(k){
    const v=obj[k];
    const label=labels[k]||k;
    const complex=!!(v&&typeof v==="object");
    html+='<div class="bf-row"><div class="bf-head"><span class="bf-label">'+esc(label)+'</span>'+
      '<code class="bf-code">'+esc(k)+'</code>'+
      '<button type="button" class="bf-del btn xs ghost" data-del="'+esc(k)+'">删除</button></div>'+
      (complex
        ?'<textarea class="bf-edit mono" data-key="'+esc(k)+'" rows="5" spellcheck="false">'+esc(JSON.stringify(v,null,2))+'</textarea>'
        :'<input class="bf-edit mono" data-key="'+esc(k)+'" value="'+esc(v==null?"":String(v))+'">')+
      '</div>';
  });
  html+='<div class="bf-tools"><button type="button" class="btn sm" id="addBibleField">＋ 添加字段</button></div>';
  wrap.innerHTML=html;
}
function collectBibleFromForm(){
  const obj={};
  const rows=document.querySelectorAll("#bibleFormFields .bf-row");
  rows.forEach(function(row){
    const edit=row.querySelector(".bf-edit");
    if(!edit)return;
    const nk=row.querySelector(".bf-newkey");
    const key=(nk?(nk.value||"").trim():String(edit.getAttribute("data-key")||"").trim());
    if(!key)return;
    const raw=(edit.value||"").trim();
    if(!raw){obj[key]="";return;}
    let parsed=null;
    try{parsed=JSON.parse(raw);}catch(_){parsed=null;}
    obj[key]=(parsed===null)?raw:parsed;
  });
  return obj;
}
function renderBible(){
  const n=state.novel;
  $("bibleVersion").textContent=n?("v"+n.story_bible_version+" · 更新于 "+timeAgo(n.updated_at)):"";
  $("saveBible").disabled=!n;
  if(n&&!state.bibleDirty&&document.activeElement!==$("bible")){
    state.editBibleVersion=n.story_bible_version;
    $("bible").value=JSON.stringify(n.story_bible||{},null,2);
    if(state.bibleForm)renderBibleForm();
  }
  if(state.bibleForm&&!state.bibleDirty)renderBibleForm();
  $("dirtyTag").classList.toggle("on",!!(state.bibleDirty&&n));
}
function proseBlocks(text){
  return String(text==null?"":text).split(/\n\s*\n/);
}
function renderProseBlocks(blocks,from,to){
  const html=[];
  const end=Math.min(to,blocks.length);
  for(let i=Math.max(0,from);i<end;i++){
    const b=blocks[i];
    if(!b)continue;
    const lines=b.split(/\n/).map(esc).join("<br>");
    html.push("<p>"+lines+"</p>");
  }
  return html.join("");
}
function renderProse(text){
  if(!text)return '<p style="color:var(--faint)">（本章暂无正文）</p>';
  return renderProseBlocks(proseBlocks(text),0,9999999);
}
function chapterActions(c){
  const acts=[];
  const editable=["WAITING_APPROVAL","DRAFT_READY","FAILED"];
  acts.push('<button class="btn xs ghost" title="查看本章草稿版本并回滚" onclick="openDraftHistory(\''+esc(c.id)+'\')">📑 历史</button>');
  acts.push('<button class="btn xs ghost" title="回放本章最近一次生成的事件与打字机效果" onclick="openRunReplay(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+')">🎞 回放</button>');
  if(hasBody(c)&&editable.indexOf(c.status)>=0&&c.status!=="PUBLISHED_MANUALLY")
    acts.push('<button class="btn xs" onclick="openEdit(\''+esc(c.id)+'\')">✏️ 编辑正文</button>');
  if(hasBody(c)&&editable.includes(c.status))
    acts.push('<button class="btn xs" onclick="act(\'/api/chapters/'+esc(c.id)+'/review\',\'{}\',\'重新审查\',\'重新审查完成\')">🔍 重新审查</button>');
  if(hasBody(c)&&c.status==="WAITING_APPROVAL"&&c.review&&c.review.passed)
    acts.push('<button class="btn xs success" onclick="act(\'/api/chapters/'+esc(c.id)+'/approve\',\'{}\',\'批准\',\'已批准\')">✅ 批准</button>');
  if(hasBody(c)&&(c.status==="DRAFT_READY"||c.status==="EXPORTED")&&c.review&&c.review.passed){
    acts.push('<button class="btn xs" onclick="exportChapter(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+',\'txt\')">TXT</button>');
    acts.push('<button class="btn xs" onclick="exportChapter(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+',\'md\')">MD</button>');
    acts.push('<button class="btn xs" onclick="exportChapter(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+',\'json\')">JSON</button>');
    acts.push('<button class="btn xs" onclick="exportChapter(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+',\'docx\')">DOCX</button>');
  }
  if(c.status==="EXPORTED")
    acts.push('<button class="btn xs" onclick="openPublish(\''+esc(c.id)+'\',\''+esc(c.novel_id)+'\','+c.number+')">🚀 已人工发布</button>');
  if(c.status==="FAILED"&&!hasBody(c)&&c.novel_id)
    acts.push('<button class="btn xs danger" onclick="retryChapter(\''+esc(c.novel_id)+'\','+c.number+')">↻ 重试生成</button>');
  const n=state.novel;
  const isBusy=!!(CH[c.status]&&CH[c.status].busy);
  if(n&&!isBusy&&c.status!=="EXPORTED"&&c.number>(n.current_chapter||0))
    acts.push('<button class="btn xs danger" onclick="rewriteChapter(\''+esc(c.id)+'\')" title="保留历史并排队生成新稿">重新生成</button>');
  return acts.join("");
}
function renderReader(){
  closeStalePublication();
  const box=$("reader");
  const c=chapterOf(state.selected);
  if(!c){
    box.innerHTML='<div class="empty" style="padding-top:80px"><div class="big">📖</div><p>选择左侧章节开始阅读，或点击「＋ 生成下一章」开始创作。</p></div>';
    return;
  }
  if(state.expandChapter!==c.id){state.expandChapter=c.id;state.readerExpand=false;}
  let fail="";
  if(c.status==="FAILED"){
    if(c.review&&c.review.blockingIssues&&c.review.blockingIssues.length)
      fail='<div class="ch-fail"><div class="t">⚠️ 自动审查未通过</div><ul class="probs">'+c.review.blockingIssues.map(function(x){return '<li class="p-bad">'+esc(codeMsg(x))+'</li>';}).join("")+'</ul></div>';
    else if(!hasBody(c)){
      const job=state.jobs.find(function(j){return j.chapter_number===c.number&&j.status==="FAILED";});
      fail='<div class="ch-fail"><div class="t">✖️ 本章生成失败</div><div>'+esc(job?flattenError(job.error):"")+'</div></div>';
    }
  }
  let reviewBox="";
  if(c.review&&(c.review.score!=null||(c.review.blockingIssues&&c.review.blockingIssues.length)||(c.review.issues&&c.review.issues.length)||(c.review.warnings&&c.review.warnings.length))){
    const passed=c.review.passed;
    const scoreCls=passed?"pass":"fail";
    const issues=(c.review.issues||[]).map(function(x){return '<li class="p-warn">'+esc(codeMsg(x))+'</li>';});
    const warnings=(c.review.warnings||[]).map(function(x){return '<li class="p-warn">'+esc(codeMsg(x))+'</li>';});
    const blocking=(c.review.blockingIssues||[]).map(function(x){return '<li class="p-bad">'+esc(codeMsg(x))+'</li>';});
    const list=blocking.concat(issues,warnings);
    reviewBox='<details class="review-box"><summary>🔎 查看审查结果（得分 '+esc(c.review.score)+(passed?" · 通过":" · 未通过")+'）</summary>'+
      '<div style="display:flex;gap:8px;align-items:center;margin:6px 0 4px">'+
      '<span class="score '+scoreCls+'">'+(passed?"✅ 通过":"❌ 未通过")+'</span>'+
      '<span class="score '+scoreCls+'">得分 '+esc(c.review.score)+'</span></div>'+
      (list.length?'<ul class="probs">'+list.join("")+'</ul>':'<div style="color:var(--ok);font-size:13px">无问题</div>')+
      '</details>';
  }
  let outline="";
  // Persisted rows expose the snake_case projection (``goal``/``hook``); the
  // model contract uses ``chapterGoal``/``nextChapterHook``. Read both so the
  // 本章梗概 panel actually shows the goal and hook that are stored in the DB.
  const goal=c.chapterGoal||c.goal||"";
  const hook=c.nextChapterHook||c.hook||"";
  if(goal||(c.beats&&c.beats.length)||hook){
    const beats=(c.beats||[]).map(function(b){return '<li>'+esc(typeof b==="string"?b:(b.goal||JSON.stringify(b)))+'</li>';}).join("");
    outline='<div class="outline-box"><h4>🧭 本章梗概</h4>'+
      (goal?'<div style="margin-bottom:6px"><b>目标：</b>'+esc(goal)+'</div>':'')+
      (beats?'<ul class="probs">'+beats+'</ul>':'')+
      (hook?'<div style="margin-top:6px"><b>下章钩子：</b>'+esc(hook)+'</div>':'')+
      '</div>';
  }
  const sorted=state.chapters.slice().sort(function(a,b){return a.number-b.number;});
  const ridx=sorted.findIndex(function(x){return x.id===c.id;});
  const prevC=ridx>0?sorted[ridx-1]:null;
  const nextC=(ridx>=0&&ridx<sorted.length-1)?sorted[ridx+1]:null;
  const nav='<div class="reader-nav">'+
    '<button class="btn xs nav" '+(prevC?'onclick="openChapter(\''+esc(prevC.id)+'\')"':'disabled')+'>◀ 上一章</button>'+
    '<span class="nav-num">'+c.number+' / '+sorted.length+'</span>'+
    '<button class="btn xs nav" '+(nextC?'onclick="openChapter(\''+esc(nextC.id)+'\')"':'disabled')+'>下一章 ▶</button>'+
    '</div>';
  const meta=hasBody(c)
    ? '正文约 '+fmtNum(contentLen(c))+' 字 · '+(c.model?esc(c.model):"")+' · '+esc(timeAgo(c.generated_at||c.updated_at))
    : esc(timeAgo(c.updated_at));
  let bodyHtml;
  if(revealActive(c.number)){
    const r=state.reveal;
    bodyHtml='<div class="reader"><div class="live-prose" id="liveProse">'+esc(r.full.slice(0,r.shown))+'</div><span class="caret"></span></div>';
  }else if((CH[c.status]&&CH[c.status].busy)&&!hasBody(c)){
    const label=(CH[c.status]&&CH[c.status].label)||c.status;
    bodyHtml='<div class="reader"><p class="genhint"><span class="spin"></span> '+label+'… 已接收 '+fmtNum(state.streaming.chars)+' 字</p></div>';
  }else if(!c.content&&contentLen(c)>0){
    // The list is polled without prose bodies; the full text is on its way.
    bodyHtml='<div class="reader"><p class="genhint"><span class="spin"></span> 正在加载正文…</p></div>';
    ensureDetail(c.id);
  }else{
    const _blocks=proseBlocks(c.content);
    if(_blocks.length>250&&!state.readerExpand){
      bodyHtml='<div class="reader">'+renderProseBlocks(_blocks,0,250)+
        '<div class="more-bar"><span>正文共 '+_blocks.length+' 段 · 已先渲染前 250 段，避免超长页面卡顿</span>'+
        '<button class="btn sm" id="readerExpandAll">展开剩余 '+(_blocks.length-250)+' 段</button></div></div>';
    }else{
      bodyHtml='<div class="reader">'+renderProseBlocks(_blocks,0,_blocks.length)+'</div>';
    }
  }
  box.innerHTML='<div class="reader-head">'+
    '<div class="reader-nav-wrap">'+nav+'</div>'+
    '<div class="num">第 '+c.number+' 章</div>'+
    '<h2>'+esc(c.title||"（未命名）")+'</h2>'+
    '<div class="reader-meta">'+meta+'</div>'+
    '<div class="reader-actions">'+chapterActions(c)+'</div>'+
    '</div>'+
    fail+outline+reviewBox+
    bodyHtml;
  const expandBtn=$("readerExpandAll");
  if(expandBtn)expandBtn.addEventListener("click",function(){state.readerExpand=true;renderReader();});
}
/* ---------------- actions ---------------- */
async function act(url,body,doing,done){
  try{
    toast((doing||"提交")+"…","info");
    const chapterAction=url.match(/^\/api\/chapters\/([^/]+)\/(review|approve)$/);
    if(chapterAction){
      const current=chapterOf(chapterAction[1]);
      if(!current?.updated_at||state.selected!==current.id)throw new Error("请重新打开章节后再试");
      body=JSON.stringify({expectedUpdatedAt:current.updated_at});
    }
    await api(url,{method:"POST",body:body||"{}"});
    toast(done||"操作成功","ok");
    await refresh(true);
  }catch(e){
    const ex=explainError(e.message);
    if(ex&&ex.kind==="config"){setBanner(ex);toast(ex.title,"err");return;}
    toast("操作失败："+e.message,"err");
  }
}
function errToast(e,prefix){
  const ex=explainError(e.message);
  if(ex&&ex.kind==="config"){setBanner(ex);toast(ex.title,"err");return;}
  toast((prefix||"操作失败：")+e.message,"err");
}
function toggleNew(){const p=$("newPanel");p.hidden=!p.hidden;if(!p.hidden)$("newTitle").focus();}
function closeNew(){$("newPanel").hidden=true;}
function readLast(){
  try{const v=JSON.parse(localStorage.getItem("novelAgentLastRead")||"null");
    return (v&&v.novel&&v.chapter)?v:null;}catch(_){return null;}
}
function saveLast(novelId,chapterId){
  if(!novelId||!chapterId)return;
  try{localStorage.setItem("novelAgentLastRead",JSON.stringify({novel:novelId,chapter:chapterId,at:Date.now()}));}catch(_){}
}
function openChapter(cid){
  state.selected=cid;
  if(state.novel)saveLast(state.novel.id,cid);
  renderChapterList();
  renderReader();
  window.scrollTo({top:0,behavior:"smooth"});
}
async function generateNext(){
  const n=state.novel;
  if(!n)return toast("请先选择或新建一本小说","warn");
  if(n.paused)return toast("小说已暂停，请先点「继续写作」","warn");
  if(state.busy)return;
  const nextNum=(n.current_chapter||0)+1;
  const blk=state.chapters.find(function(c){return c.number===nextNum;});
  if(blk&&hasBody(blk)&&["WAITING_APPROVAL","DRAFT_READY","EXPORTED"].indexOf(blk.status)>=0)
    return toast("第 "+nextNum+" 章尚未完成「批准 → 导出 → 已人工发布」确认，请先完成后再生成下一章。","warn");
  const cfg=flowConfig();
  const body=cfg?JSON.stringify({config:cfg}):"{}";
  try{
    toast("已提交生成任务（"+flowLabel()+"）…","info");
    await api("/api/novels/"+n.id+"/chapters/generate",{method:"POST",body:body});
    toast("已排队生成第 "+nextNum+" 章","ok");
    await refresh(true);
    const nc=state.chapters.find(function(x){return x.number===nextNum;});
    if(nc){state.selected=nc.id;renderChapterList();renderReader();ensureDetail(nc.id);}
  }catch(e){errToast(e);}
}
async function retryChapter(nid,number){
  try{
    await api("/api/novels/"+nid+"/chapters/generate",{method:"POST",body:JSON.stringify({chapterNumber:number})});
    toast("已重新排队生成第 "+number+" 章","ok");
    await refresh(true);
  }catch(e){errToast(e);}
}
async function rewriteChapter(cid){
  if(!confirm("确定重新生成本章吗？生成期间保留原正文，可在历史中查看旧稿。"))return;
  try{
    await api("/api/chapters/"+cid+"/rewrite",{method:"POST",body:JSON.stringify({expectedUpdatedAt:chapterOf(cid)?.updated_at})});
    toast("已保留原稿并排队生成","ok");
    await refresh(true);
  }catch(e){errToast(e);}
}
async function downloadReceipt(result,filename){
  if(!/^\/api\/exports\/[a-zA-Z0-9_-]+\/download$/.test(result.downloadUrl||""))throw new Error("交付文件链接无效");
  const headers=eventAuthHeaders();
  const response=await fetch(result.downloadUrl,{headers,mode:"same-origin",redirect:"error",cache:"no-store"});
  if(!response.ok||response.headers.get("content-type")?.split(";")[0]!=="application/octet-stream"){
    throw new Error("服务端已导出，但下载校验失败。请核对文件或重试下载。");
  }
  const url=URL.createObjectURL(await response.blob());
  const a=document.createElement("a");
  a.href=url;a.download=filename;document.body.appendChild(a);
  try{a.click();}finally{a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);}
}
async function exportBook(fmt){
  const n=state.novel;if(!n)return;
  try{
    const x=await api("/api/novels/"+n.id+"/export-book",{method:"POST",body:JSON.stringify({format:fmt})});
    await downloadReceipt(x,"book-"+n.id+"."+fmt);
    toast("已请求下载全本 "+fmt.toUpperCase()+"（含 "+x.chapters+" 章）","ok");
  }catch(e){errToast(e,"导出全本失败：");}
}
async function exportChapter(cid,nid,number,fmt){
  try{
    const x=await api("/api/chapters/"+cid+"/export",{method:"POST",body:JSON.stringify({novelId:nid,chapterNumber:number,format:fmt,expectedUpdatedAt:chapterOf(cid)?.updated_at})});
    try{
      if(!x.exportId||x.downloadUrl!=="/api/exports/"+x.exportId+"/download")throw new Error("下载链接与导出记录不一致，请重新导出");
      await downloadReceipt(x,"chapter-"+number+"-"+cid+"."+fmt);
      toast("已请求下载 "+fmt.toUpperCase(),"ok");
    }finally{await refresh(true);}
  }catch(e){errToast(e,"导出失败：");}
}
function openEdit(cid){
  return ensureDetail(cid).then(function(detail){
    const c=detail;
    if(!c)return;
    openModal("✏️ 编辑正文（第 "+c.number+" 章）",
      '<label class="f">章节标题<input type="text" id="mTitle" value="'+esc(c.title||"")+'"></label>'+
      '<label class="f">正文（保存后自动进入待审查）<textarea id="mContent" rows="14" style="min-height:320px">'+esc(c.content||"")+'</textarea></label>',
      [{label:"保存",primary:true,fn:function(){submitEdit(cid,c.updated_at);}},
       {label:"取消",primary:false,fn:closeModal}]);
  });
}
async function submitEdit(cid,expectedUpdatedAt){
  const body={expectedUpdatedAt,title:$("mTitle").value,content:$("mContent").value};
  try{
    await api("/api/chapters/"+cid,{method:"PATCH",body:JSON.stringify(body)});
    toast("草稿已保存，请重新审查","ok");
    closeModal();await refresh(true);
  }catch(e){errToast(e,"保存失败：");}
}
let publication=null;
function closeStalePublication(){
  if(publication&&!publication.current()){
    closeModal();
    toast("章节已变化，请重新核对实际发布的文件","warn");
  }
}
async function openPublish(cid,nid,number){
  const expectedUpdatedAt=chapterOf(cid)?.updated_at;
  function current(){
    const c=chapterOf(cid);
    return !!expectedUpdatedAt&&state.novel?.id===nid&&state.selected===cid&&c?.novel_id===nid&&
      c.id===cid&&c.number===number&&c.status==="EXPORTED"&&c.updated_at===expectedUpdatedAt;
  }
  if(!current())return toast("请刷新后重新打开本章","warn");
  const ctx={cid,nid,number,expectedUpdatedAt,current,ids:new Set(),saving:false};
  openModal("🚀 人工发布确认（第 "+number+" 章）",
    '<p style="margin:0 0 12px;font-size:13.5px;color:var(--muted)">请先在目标平台（番茄小说等）手动上传本章导出稿，发布成功后再回来确认。</p>'+
    '<label class="f">实际发布的导出文件<select id="pExport" disabled><option value="">正在核对导出记录…</option></select></label>'+
    '<label class="f">发布平台（必填）<input type="text" id="pPlatform" placeholder="例如：番茄小说"></label>'+
    '<label class="f">操作人（必填）<input type="text" id="pOperator" value="local-user"></label>'+
    '<label class="f">外部链接（可选）<input type="text" id="pUrl" placeholder="https://…"></label>'+
    '<label class="f">备注（可选）<input type="text" id="pNotes"></label>',
    [{label:"确认已发布",primary:true,fn:function(){submitPublish(ctx);}},
     {label:"取消",primary:false,fn:closeModal}]);
  publication=ctx;
  const select=$("pExport");
  const submit=$("modalFoot").querySelector("button.primary");
  submit.disabled=true;
  try{
    const list=await api("/api/chapters/"+encodeURIComponent(cid)+"/exports");
    if(publication!==ctx)return;
    if(!current()||list?.chapterId!==cid||list.novelId!==nid||list.chapterNumber!==number||
      list.updatedAt!==expectedUpdatedAt||!Array.isArray(list.receipts)||list.receipts.some(function(item){
        return !item||typeof item.exportId!=="string"||!/^[a-zA-Z0-9_-]+$/.test(item.exportId)||!["txt","md","json","docx"].includes(item.format);
      }))throw new Error("章节或导出记录已变化，请刷新后重新确认");
    if(!list.receipts.length)throw new Error("当前稿件没有可核验的文件，请重新导出并核对实际发布版本");
    select.replaceChildren();
    if(list.receipts.length>1)select.add(new Option("请选择实际上传的格式",""));
    list.receipts.forEach(function(item){
      ctx.ids.add(item.exportId);
      select.add(new Option(item.format.toUpperCase()+" · "+item.exportId.slice(0,8),item.exportId));
    });
    select.disabled=false;
    select.onchange=function(){submit.disabled=ctx.saving||!ctx.ids.has(select.value);};
    select.onchange();
  }catch(e){
    if(publication!==ctx)return;
    select.replaceChildren(new Option("请刷新后重新核对文件",""));
    errToast(e,"导出记录不可用，");
  }
}
async function submitPublish(ctx){
  if(!ctx||ctx!==publication||ctx.saving)return;
  if(!ctx.current())return closeStalePublication();
  const {cid,nid,number,expectedUpdatedAt}=ctx;
  const exportId=$("pExport").value;
  if(!ctx.ids.has(exportId))return toast("请选择实际上传的导出文件","warn");
  const platform=$("pPlatform").value.trim();
  const operator=$("pOperator").value.trim();
  if(!platform||!operator)return toast("平台与操作人必填","warn");
  const body={exportId,expectedUpdatedAt,novelId:nid,chapterNumber:number,platform,operator};
  if($("pUrl").value.trim())body.externalUrl=$("pUrl").value.trim();
  if($("pNotes").value.trim())body.notes=$("pNotes").value.trim();
  const intent=JSON.stringify(body);
  if(ctx.intent!==intent){ctx.intent=intent;ctx.publishedAt=new Date().toISOString();}
  body.publishedAt=ctx.publishedAt;
  ctx.saving=true;
  $("modalFoot").querySelector("button.primary").disabled=true;
  $("pExport").disabled=true;
  try{
    await api("/api/chapters/"+cid+"/publish",{method:"POST",body:JSON.stringify(body)});
    if(publication!==ctx)return;
    toast("已确认第 "+number+" 章发布完成","ok");
    closeModal();await refresh(true);
  }catch(e){if(publication===ctx)errToast(e,"发布确认失败：");}
  finally{
    if(publication===ctx){
      ctx.saving=false;
      $("pExport").disabled=false;
      $("pExport").onchange();
    }
  }
}
/* ---------------- draft history & run replay ---------------- */
function sleep(ms){return new Promise(function(r){setTimeout(r,ms);});}
let dhCtx=null;
async function openDraftHistory(cid){
  const c=await ensureDetail(cid)||chapterOf(cid);
  if(!c)return;
  let data;
  try{data=await api("/api/chapters/"+cid+"/history");}
  catch(e){errToast(e);return;}
  const versions=data.versions||[];
  if(!versions.length){toast("该章节还没有历史草稿版本","warn");return;}
  dhCtx={cid:cid,c:c,versions:versions};
  renderDraftList();
}
function renderDraftList(){
  const vs=dhCtx.versions.slice().reverse();
  const rows=vs.map(function(v,i){
    const origin=(v.passed===true||v.passed===false)?"模型生成":"手动编辑/回滚";
    const review=v.passed===true?'<span class="badge b-WAITING_APPROVAL">✅ 审查通过</span>':
      (v.passed===false?'<span class="badge b-FAILED">审查未过</span>':'<span class="badge b-PENDING">未审查</span>');
    return '<div class="hist-row"><div class="hist-meta">'+
      '<b>v'+v.version+'</b> · '+esc(timeAgo(v.createdAt))+' · '+esc(origin)+' '+review+
      '<div class="hist-title">'+esc(v.title||"（未命名）")+'</div></div>'+
      '<div class="hist-actions">'+
      '<button class="btn xs" onclick="showDraftPreview('+i+')">预览</button>'+
      '<button class="btn xs" onclick="diffDraft('+i+')">与当前对比</button>'+
      '<button class="btn xs danger" onclick="rollbackDraft('+i+')">回滚到此版</button>'+
      '</div></div>';
  }).join("");
  const lock=dhCtx.c.status==="PUBLISHED_MANUALLY"
    ? '<div style="color:var(--bad);margin-bottom:10px">当前章节已人工发布，正文不可回滚。</div>' : "";
  openModal("📑 草稿版本历史（第 "+dhCtx.c.number+" 章）",
    '<div class="hist-note">'+lock+'每一版草稿都留档于此；回滚会生成一个新版本，不会清空历史，且需重新审查。</div>'+
    '<div class="hist-list">'+rows+'</div>',
    [{label:"关闭",primary:false,fn:closeModal}]);
}
function showDraftPreview(i){
  const v=dhCtx.versions[i];
  openModal("📖 预览 v"+v.version,
    '<div class="modal-read"><h3 style="margin-top:0">'+esc(v.title||"（未命名）")+'</h3>'+renderProse(v.content||"（该版本无正文）")+'</div>',
    [{label:"返回列表",primary:false,fn:renderDraftList},{label:"关闭",primary:false,fn:closeModal}]);
}
function diffHtml(oldText,newText){
  const a=splitTextLines(oldText),b=splitTextLines(newText);
  const out=[];
  if(a.length===b.length){
    let same=true;
    for(let i=0;i<a.length;i++){if(a[i]!==b[i]){same=false;break;}}
    if(same){for(let i=0;i<a.length;i++)out.push(dlRow("same",a[i]));return out.join("");}
  }
  let p=0;
  while(p<a.length&&p<b.length&&a[p]===b[p]){out.push(dlRow("same",a[p]));p++;}
  let qa=a.length-1,qb=b.length-1;
  while(qa>=p&&qb>=p&&a[qa]===b[qb]){qa--;qb--;}
  const suffix=[];
  for(let k=qb+1;k<b.length;k++)suffix.push(dlRow("same",b[k]));
  const A=a.slice(p,qa+1),B=b.slice(p,qb+1);
  if(!A.length&&!B.length)return out.concat(suffix).join("");
  if((A.length+1)*(B.length+1)>1500000){
    for(let i=0;i<A.length;i++)out.push(dlRow("rem",A[i]));
    for(let j=0;j<B.length;j++)out.push(dlRow("add",B[j]));
    return out.concat(suffix).join("");
  }
  const n=A.length,m=B.length;
  const dp=Array.from({length:n+1},function(){return new Array(m+1).fill(0);});
  for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)
    dp[i][j]=A[i]===B[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1]);
  let i=0,j=0,remRun=[],addRun=[];
  const flush=function(){
    if(!remRun.length&&!addRun.length)return;
    if(remRun.length===addRun.length){
      for(let x=0;x<remRun.length;x++)out.push(inlineRow(remRun[x],addRun[x]));
    }else{
      for(let x=0;x<remRun.length;x++)out.push(dlRow("rem",remRun[x]));
      for(let x=0;x<addRun.length;x++)out.push(dlRow("add",addRun[x]));
    }
    remRun=[];addRun=[];
  };
  while(i<n&&j<m){
    if(A[i]===B[j]){flush();out.push(dlRow("same",A[i]));i++;j++;}
    else if(dp[i+1][j]>=dp[i][j+1]){remRun.push(A[i]);i++;}
    else{addRun.push(B[j]);j++;}
  }
  while(i<n){remRun.push(A[i]);i++;}
  while(j<m){addRun.push(B[j]);j++;}
  flush();
  return out.concat(suffix).join("");
}
function splitTextLines(s){return String(s==null?"":s).split(String.fromCharCode(10));}
function dlRow(cls,line){return '<div class="dl '+cls+'">'+esc(line||" ")+'</div>';}
function inlineRow(remLine,addLine){
  if(remLine===addLine)return dlRow("same",remLine);
  if((remLine.length+1)*(addLine.length+1)>900000)
    return dlRow("rem",remLine)+dlRow("add",addLine);
  const a=Array.from(remLine),b=Array.from(addLine);
  const n=a.length,m=b.length;
  const dp=Array.from({length:n+1},function(){return new Array(m+1).fill(0);});
  for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)
    dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1]);
  let i=0,j=0,segs=[];
  const push=function(cls,txt){if(txt)segs.push('<span class="x '+cls+'">'+esc(txt)+'</span>');};
  while(i<n&&j<m){
    if(a[i]===b[j]){push("same",a[i]);i++;j++;}
    else if(dp[i+1][j]>=dp[i][j+1]){push("rem",a[i]);i++;}
    else{push("add",b[j]);j++;}
  }
  while(i<n){push("rem",a[i]);i++;}
  while(j<m){push("add",b[j]);j++;}
  return '<div class="dl chg">'+segs.join("")+'</div>';
}

function diffSegStats(html){
  const rem=(html.match(/class="x rem"/g)||[]).length+(html.match(/class="dl rem"/g)||[]).length;
  const add=(html.match(/class="x add"/g)||[]).length+(html.match(/class="dl add"/g)||[]).length;
  return {rem:rem,add:add};
}
function foldSameRows(html){
  const re=/<div class="dl (same|rem|add|chg)">[\s\S]*?<\/div>/g;
  const toks=[];let last=0,m;
  while((m=re.exec(html))!==null){
    if(m.index>last)toks.push(html.slice(last,m.index));
    toks.push(m[0]);last=m.index+m[0].length;
  }
  if(last<html.length)toks.push(html.slice(last));
  const kind=function(t){return t.indexOf('class="dl same"')>=0?"same":(t.indexOf('class="dl rem"')>=0?"rem":(t.indexOf('class="dl add"')>=0?"add":(t.indexOf('class="dl chg"')>=0?"chg":null)));};
  const out=[];const keep=2,minRun=6;
  for(let i=0;i<toks.length;){
    if(kind(toks[i])==="same"){
      let j=i;while(j<toks.length&&kind(toks[j])==="same")j++;
      if(j-i>=minRun){
        for(let k=i;k<i+keep;k++)out.push(toks[k]);
        const mid=j-i-2*keep;
        out.push('<details class="dl-fold"><summary>'+mid+' 行相同上下文（点击展开）</summary>');
        for(let k=i+keep;k<j-keep;k++)out.push(toks[k]);
        out.push('</details>');
        for(let k=j-keep;k<j;k++)out.push(toks[k]);
      }else{
        for(let k=i;k<j;k++)out.push(toks[k]);
      }
      i=j;
    }else{out.push(toks[i]);i++;}
  }
  return out.join("");
}
function diffDraft(i){
  const v=dhCtx.versions[i];
  const cur=dhCtx.c.content||"",oldV=v.content||"";
  const raw=diffHtml(cur,oldV);
  const st=diffSegStats(raw);
  const title="对比：当前稿 vs v"+v.version;
  let head,body;
  if(!st.rem&&!st.add){
    head='<div class="hist-note">当前稿与该版本正文完全一致。</div>';
    body='<div class="dl-box"><div class="dl same" style="padding:8px 6px">两版正文没有差异，无需回滚。</div></div>';
  }else{
    head='<div class="dl-legend"><span class="dl-tag rem">红</span> 仅当前稿（-'+st.rem+' 处）<span class="dl-tag add" style="margin-left:12px">绿</span> 仅所选版本（+'+st.add+' 处）</div>';
    body='<div class="dl-box">'+foldSameRows(raw)+'</div>';
  }
  openModal(title,head+body,
    [{label:"返回列表",primary:false,fn:renderDraftList},{label:"关闭",primary:false,fn:closeModal}]);
}
async function rollbackDraft(i){
  const v=dhCtx.versions[i];
  if(dhCtx.c.status==="PUBLISHED_MANUALLY"){toast("已发布章节不可回滚","warn");return;}
  if(!confirm("确定回滚到 v"+v.version+" 吗？将生成新版本并需重新审查。"))return;
  try{
    await api("/api/chapters/"+dhCtx.cid+"/rollback",{method:"POST",body:JSON.stringify({version:v.version,expectedUpdatedAt:dhCtx.c.updated_at})});
    toast("已回滚到 v"+v.version,"ok");
    closeModal();await refresh(true);
  }catch(e){errToast(e,"回滚失败：");}
}
let replayCtx=null;
async function openRunReplay(cid,nid,number){
  if(replayCtx&&replayCtx.running)replayCtx.stop=true;
  let data;
  try{data=await api("/api/novels/"+nid+"/chapters/"+number+"/timeline");}
  catch(e){errToast(e);return;}
  const events=data.events||[];
  if(!events.length){toast("该章节还没有可回放的事件记录（生成期间写入 events 表）","warn");return;}
  replayCtx={cid:cid,events:events,index:0,running:false,stop:false,paused:false};
  openModal("🎞 回放第 "+number+" 章生成过程（"+events.length+" 条事件）",
    '<div class="replay-stage" id="rpStage"></div>'+'<div class="replay-progress"><div class="rp-bar"><i id="rpBar"></i></div><span id="rpPos"></span></div>'+
    '<div class="replay-text" id="rpText"><span style="color:var(--faint)">点击「▶ 开始回放」查看。</span></div>'+
    '<div class="replay-log" id="rpLog"></div>',
    [{label:"▶ 开始",primary:true,fn:startReplay},
     {label:"⏸ 暂停/继续",primary:false,fn:toggleReplayPause},
     {label:"关闭",primary:false,fn:closeReplay}]);
  $("rpStage").textContent="共 "+events.length+" 条事件，按 SSE 原序重现：";
}
function closeReplay(){if(replayCtx)replayCtx.stop=true;closeModal();}
function toggleReplayPause(){
  if(!replayCtx||!replayCtx.running)return toast("请先开始回放","warn");
  replayCtx.paused=!replayCtx.paused;
  toast(replayCtx.paused?"已暂停":"已继续","info");
}
function replayLine(e){
  const p=e.payload||{};
  const st=p.stage?((STAGE_LABELS[p.stage]||p.stage)+" "):"";
  const text=String(p.text||"");
  let line="";
  if(e.type==="agent.stage")line="🛠 节点 "+st+(p.state==="running"?"开始":p.state==="done"?"完成":p.state);
  else if(e.type==="agent.run")line="🧠 流水线状态 → "+(p.status==="SUCCEEDED"?"成功":p.status);
  else if(e.type==="chapter.status")line="📌 章节状态 → "+((CH[p.status]&&CH[p.status].label)||p.status);
  else if(e.type==="checkpoint.saved")line="💾 检查点已保存（"+st+"）";
  else if(e.type==="llm.delta")line="✍️ "+st+"增量 "+text.length+" 字";
  else if(e.type==="llm.text")line="📃 校验通过，正文 "+text.length+" 字开始揭示";
  else if(e.type==="chapter.ready")line="🏁 完成（"+((CH[p.status]&&CH[p.status].label)||p.status)+"）";
  else line=e.type;
  const div=document.createElement("div");
  div.className="rp-line";div.textContent="#"+e.id+" "+line;
  const log=$("rpLog");
  if(!log)return;
  log.appendChild(div);log.scrollTop=log.scrollHeight;
}
function updateReplayProgress(){
  const bar=$("rpBar"),pos=$("rpPos");
  if(!bar||!replayCtx)return;
  const n=Math.max(1,(replayCtx.events||[]).length);
  const done=Math.max(0,Math.min(n,(replayCtx.index<0?0:replayCtx.index+1)));
  bar.style.width=Math.round(100*done/n)+"%";
  if(pos)pos.textContent=done+"/"+n;
}
function revealPlaybackText(el,full){
  if(!el)return Promise.resolve();
  const total=String(full||"").length;
  el.textContent="";
  if(!total)return Promise.resolve();
  const sp=(replayCtx&&replayCtx.speed)||1;
  const frames=Math.max(12,Math.round(90/sp));
  const step=Math.max(1,Math.round(total/frames));
  let shown=0;
  return new Promise(function(resolve){
    const tick=function(){
      if(!document.getElementById("rpLog")){el.textContent=String(full||"");return resolve();}
      if(replayCtx&&(replayCtx.stop||replayCtx.finish)){el.textContent=String(full||"");return resolve();}
      shown=Math.min(total,shown+step);
      el.textContent=String(full||"").slice(0,shown);
      if(shown>=total)return resolve();
      setTimeout(tick,Math.max(8,Math.round(16/sp)));
    };
    tick();
  });
}
async function startReplay(){
  if(!replayCtx||replayCtx.running)return;
  replayCtx.running=true;replayCtx.stop=false;replayCtx.paused=false;replayCtx.finish=false;replayCtx.speed=replayCtx.speed||1;
  const foot=$("modalFoot");
  if(foot&&!foot.querySelector("[data-replay-speed]")){
    const seq=[1,2,4];
    const sb=document.createElement("button");
    sb.className="btn sm";sb.dataset.replaySpeed="1";
    sb.textContent="速度 "+replayCtx.speed+"×";
    sb.onclick=function(){
      replayCtx.speed=seq[(seq.indexOf(replayCtx.speed)+1)%seq.length]||1;
      sb.textContent="速度 "+replayCtx.speed+"×";
    };
    foot.insertBefore(sb,foot.firstChild);
  }
  if(foot&&!foot.querySelector("[data-replay-skip]")){
    const skip=document.createElement("button");
    skip.className="btn sm";skip.dataset.replaySkip="1";
    skip.textContent="⏩ 完成";
    skip.onclick=function(){if(replayCtx)replayCtx.finish=true;};
    foot.insertBefore(skip,foot.firstChild);
  }
  const text=$("rpText");
  if(text)text.textContent="";
  replayCtx.index=-1;updateReplayProgress();
  const spd=function(){return (replayCtx&&replayCtx.speed)||1;};
  const parseT=function(s){const t=new Date(s).getTime();return isNaN(t)?0:t;};
  let prevT=0;
  for(let k=0;k<replayCtx.events.length&&!replayCtx.stop&&!replayCtx.finish;k++){
    while(replayCtx.paused&&!replayCtx.stop&&!replayCtx.finish)await sleep(Math.round(120/spd()));
    if(replayCtx.stop||replayCtx.finish||!document.getElementById("rpLog")){replayCtx.stop=true;break;}
    const e=replayCtx.events[k];replayCtx.index=k;
    replayLine(e);
    if(e.type==="llm.text"){
      const full=String((e.payload&&e.payload.text)||"");
      await revealPlaybackText(text,full);
    }else if(e.type==="llm.delta"){
      if(text&&!text.textContent.length)text.textContent="正在实时接收增量…";
    }
    updateReplayProgress();
    const ts=parseT(e.created_at||e.createdAt);
    if(k>0&&ts>0&&prevT>0){
      await sleep(Math.min(2500,Math.max(80,Math.round((ts-prevT)*0.8/spd()))));
    }else{
      await sleep(Math.round(120/spd()));
    }
    prevT=ts||prevT;
  }
  replayCtx.running=false;
  if(replayCtx.stop||replayCtx.finish){replayCtx.index=Math.max(0,replayCtx.events.length-1);updateReplayProgress();}
  if(text&&!replayCtx.stop)text.textContent+="\n回放完成";
}
/* ---------------- modal ---------------- */
function openModal(title,body,footBtns){
  publication=null;
  const t=$("modalTitle");
  t.innerHTML=esc(title)+'<span class="spacer"></span><button class="btn ghost sm" id="modalClose">✕</button>';
  $("modalClose").onclick=closeModal;
  $("modalBody").innerHTML=body;
  const foot=$("modalFoot");foot.innerHTML="";
  (footBtns||[]).forEach(function(b){
    const el=document.createElement("button");
    el.className="btn sm"+(b.primary?" primary":"");
    el.textContent=b.label;
    el.onclick=b.fn;
    foot.appendChild(el);
  });
  $("modal").hidden=false;
  const first=$("modalBody").querySelector("input,textarea");
  if(first)first.focus();
}
function closeModal(){publication=null;$("modal").hidden=true;}
/* ---------------- refresh & polling ---------------- */
let refreshNumber=0;
let requestedBook="";
function clearBook(){
  stopEventStream();
  stopRevealTicker();
  if(searchTimer)clearTimeout(searchTimer);
  state.searchToken++;
  state.ev.since=0;
  state.ev.sinceAt="";
  state.streaming={active:false,chapter:0,chars:0};
  state.reveal={chapter:0,full:null,shown:0};
  state.detail={id:"",chapter:null};
  state.novel=null;
  state.selected=null;
  state.chapters=[];state.jobs=[];state.usage=[];state.run=null;
  state.chapterQuery="";state.searchHits=null;
  state.editBibleVersion=null;state.sig="";
  if($("chapterFilter"))$("chapterFilter").value="";
  $("bible").value="";
  renderAll();
  updateBusyUI();
}
async function refresh(manual){
  const sequence=++refreshNumber;
  try{
    const xs=await api("/api/novels");
    if(sequence!==refreshNumber)return;
    const prev=requestedBook||state.novel?.id||"";
    const pick=xs.find(function(x){return x.id===prev;})||(xs[0]||null);
    if(state.novel&&state.novel.id!==pick?.id){
      if(state.bibleDirty)throw new Error("当前小说已变化，请先复制未保存的设定");
      clearBook();
    }
    state.novels=xs;
    $("novels").innerHTML=xs.length
      ? xs.map(function(n){return '<option value="'+esc(n.id)+'">'+esc(n.title)+'（已到第 '+esc(n.current_chapter)+' 章）</option>';}).join("")
      : '<option value="">（没有小说，请先新建）</option>';
    if(pick){
      $("novels").value=pick.id;
      const res=await Promise.all([
        api("/api/novels/"+pick.id),
        api("/api/novels/"+pick.id+"/chapters?light=1&limit=500"),
        api("/api/novels/"+pick.id+"/jobs"),
        api("/api/novels/"+pick.id+"/usage"),
        api("/api/novels/"+pick.id+"/runs/latest")
      ]);
      if(sequence!==refreshNumber||res[0].id!==pick.id)return;
      requestedBook=pick.id;
      state.novel=res[0];state.chapters=res[1]||[];state.jobs=res[2]||[];state.usage=res[3]||[];
      state.run=(res[4]&&res[4].run)||null;
      const lastPos=readLast();
      if(lastPos&&lastPos.novel===pick.id&&!state.chapters.some(function(x){return x.id===state.selected;})){
        const lc=state.chapters.find(function(x){return x.id===lastPos.chapter;});
        if(lc)state.selected=lc.id;
      }
      if(state.selected&&!state.chapters.some(function(x){return x.id===state.selected;}))state.selected=null;
      if(state.selected)saveLast(pick.id,state.selected);
    }else{
      state.novel=null;state.chapters=[];state.jobs=[];state.usage=[];state.run=null;
      state.detail={id:"",chapter:null};
      if(state.selected)state.selected=null;
    }
    closeStalePublication();
    setConn(true);
    ensureEventStream();
    const sig=signature();
    if(sig!==state.sig||manual){state.sig=sig;renderAll();}
    updateBusyUI();
  }catch(e){
    if(sequence!==refreshNumber)return;
    setConn(false);
    if(e.status===401){
      stopEventStream();
      if(!state.bibleDirty&&$("modal").hidden){
        clearBook();
        state.novels=[];$("novels").innerHTML="";
      }
    }
    if(e.status===401)setBanner({kind:"config",title:"服务端要求访问凭证（401）",message:"请点击右上角 🔑 输入服务端配置的 NOVEL_AUTH_TOKEN 并保存。",fix:"密钥由部署方提供；保存后凭证会自动附加到每个请求。"});
    else if(e.network||e.status===undefined)
      setBanner({kind:"offline",title:"无法连接本地服务端",message:"请确认服务端进程已在运行。",fix:"在项目根目录运行：python3 -m novel_agent.server\n（另开一个终端运行：python3 -m novel_agent.worker）"});
    else toast("刷新失败："+e.message,"err");
  }
}
function updateBusyUI(){
  const active=hasActive();
  state.active=active;
  $("progress").hidden=!active;
  $("busyTag").hidden=!active;
  $("generate").disabled=!state.novel||!!state.novel.paused||active;
  $("pause").disabled=!state.novel;
}
let pollTimer=null;
function schedule(ms){
  if(pollTimer)clearTimeout(pollTimer);
  pollTimer=setTimeout(pollTick,ms||3000);
}
async function pollTick(){
  if(!document.hidden)await refresh(false);
  schedule(state.active?1500:6000);
}

/* ---------------- theme ---------------- */
function applyTheme(t){
  document.documentElement.dataset.theme=t;
  try{localStorage.setItem("theme",t);}catch(_){}
  $("themeBtn").textContent=t==="dark"?"☀️":"🌙";
}
$("themeBtn").addEventListener("click",function(){
  const cur=document.documentElement.dataset.theme==="dark"?"dark":"light";
  applyTheme(cur==="dark"?"light":"dark");
});
(function initTheme(){
  let saved=null;try{saved=localStorage.getItem("theme");}catch(_){}
  if(saved)return applyTheme(saved);
  applyTheme(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");
})();
/* ---------------- auth ---------------- */
$("authToken").value=token();
function reconnect(value){
  const unsaved=state.bibleDirty||!$("modal").hidden||["newTitle","newGenre","newVolume","newBible"].some(id=>$(id).value.trim());
  if(unsaved&&!window.confirm("切换凭证会丢弃未保存的草稿。确认继续？"))return;
  try{
    if(value)sessionStorage.setItem("novelAuthToken",value);
    else sessionStorage.removeItem("novelAuthToken");
  }catch(_){toast("无法访问本页会话存储，请在浏览器中允许会话存储后重试","err");return;}
  stopEventStream();
  window.location.reload();
}
$("saveToken").addEventListener("click",function(){reconnect($("authToken").value.trim());});
$("clearToken").addEventListener("click",function(){reconnect("");});
$("authToken").addEventListener("click",function(e){e.stopPropagation();});
$("connDetails").addEventListener("click",function(e){e.stopPropagation();});

/* ---------------- bible ---------------- */
$("bible").addEventListener("input",function(){state.bibleDirty=true;$("dirtyTag").classList.add("on");});
$("fmtBible").addEventListener("click",function(){
  if(state.bibleForm)return;
  try{$("bible").value=JSON.stringify(JSON.parse($("bible").value),null,2);state.bibleDirty=true;$("dirtyTag").classList.add("on");toast("已格式化","ok");}
  catch(e){toast("JSON 无法格式化："+e.message,"err");}
});
$("toggleBibleForm").addEventListener("click",function(){
  state.bibleForm=!state.bibleForm;
  if(state.bibleForm&&state.novel){
    state.bibleDirty=false;
    $("bible").value=JSON.stringify(state.novel.story_bible||{},null,2);
  }
  const on=!!state.bibleForm;
  if($("bibleFormFields"))$("bibleFormFields").style.display=on?"block":"none";
  $("bible").style.display=on?"none":"";
  $("fmtBible").hidden=on;
  $("toggleBibleForm").textContent=on?"📝 JSON":"🧾 表单";
  if(on)renderBibleForm();
});
$("bibleFormFields").addEventListener("input",function(){
  state.bibleDirty=true;$("dirtyTag").classList.add("on");
});
$("bibleFormFields").addEventListener("click",function(e){
  if(!e.target||!e.target.closest)return;
  const del=e.target.closest("[data-del]");
  if(del){
    const row=del.closest(".bf-row");
    if(row){row.remove();state.bibleDirty=true;$("dirtyTag").classList.add("on");}
    return;
  }
  if(e.target.id==="addBibleField"){
    const wrap=$("bibleFormFields");
    const div=document.createElement("div");
    div.className="bf-row";
    div.innerHTML='<div class="bf-head"><input class="bf-newkey mono" placeholder="新字段 key（英文，如 arc1）">'+
      '<button type="button" class="bf-del btn xs ghost" data-del="new">删除</button></div>'+
      '<textarea class="bf-edit mono" rows="4" spellcheck="false" placeholder="值：直接写文本，或粘贴 JSON 对象/数组"></textarea>';
    wrap.insertBefore(div,wrap.querySelector(".bf-tools"));
    state.bibleDirty=true;$("dirtyTag").classList.add("on");
  }
});
$("saveBible").addEventListener("click",async function(){
  const n=state.novel;if(!n)return toast("请先选择小说","warn");
  let obj;
  if(state.bibleForm){
    obj=collectBibleFromForm();
  }else{
    try{obj=JSON.parse($("bible").value);}catch(e){return toast("JSON 语法错误："+e.message,"err");}
  }
  if(!obj||typeof obj!=="object"||Array.isArray(obj))return toast("StoryBible 必须是 JSON 对象","warn");
  try{
    const r=await api("/api/novels/"+n.id+"/story-bible",{method:"PATCH",body:JSON.stringify({storyBible:obj,expectedBibleVersion:state.editBibleVersion??n.story_bible_version})});
    if(state.novel?.id!==n.id)return;
    state.editBibleVersion=r.version;
    try{state.bibleDirty=JSON.stringify(obj)!==JSON.stringify(state.bibleForm?collectBibleFromForm():JSON.parse($("bible").value));}
    catch(_){state.bibleDirty=true;}
    toast("已保存 StoryBible 新版本 v"+(r&&r.version!==undefined?r.version:(n.story_bible_version+1)),"ok");
    await refresh(true);
  }catch(e){errToast(e,"保存失败：");}
});

/* ---------------- novel bar ---------------- */
/* ---------------- novel bar ---------------- */
$("novels").addEventListener("change",function(){
  if(state.bibleDirty||!$("modal").hidden){
    $("novels").value=state.novel?.id||"";
    toast("请先保存或撤销当前编辑后再切书","warn");
    return;
  }
  requestedBook=$("novels").value;
  clearBook();
  refresh(true);
});
$("chapterFilter").addEventListener("input",function(){
  state.chapterQuery=$("chapterFilter").value;
  state.searchHits=null;   // instant local filter first, server search after debounce
  renderChapterList();
  scheduleChapterSearch();
});
$("generate").addEventListener("click",generateNext);
$("exportBookTxt").addEventListener("click",function(){exportBook("txt");});
$("exportBookMd").addEventListener("click",function(){exportBook("md");});
$("resume").addEventListener("click",async function(){
  const n=state.novel;if(!n)return;
  const cfg=flowConfig();
  const body=cfg?JSON.stringify({config:cfg}):"{}";
  try{
    await api("/api/novels/"+n.id+"/continue",{method:"POST",body:body});
    toast("已恢复写作并生成下一章","ok");
    await refresh(true);
    const rc=state.chapters.find(function(x){return x.number===(n.current_chapter||0)+1;});
    if(rc){state.selected=rc.id;renderChapterList();renderReader();ensureDetail(rc.id);}
  }catch(e){
    if(e.status===409&&/confirm_previous_chapter_first/.test(e.data.message||"")){
      const num=(e.data.details&&e.data.details.chapterNumber)||(n.current_chapter||0)+1;
      toast("已恢复写作，但第 "+num+" 章尚未完成「批准 → 导出 → 🚀已人工发布」确认。","warn");
    }else errToast(e);
  }
});
$("pause").addEventListener("click",async function(){
  const n=state.novel;if(!n)return;
  try{await api("/api/novels/"+n.id+"/pause",{method:"POST",body:"{}"});toast("已暂停写作","ok");await refresh(true);}
  catch(e){errToast(e);}
});
$("toggleNew").addEventListener("click",toggleNew);
$("newClose").addEventListener("click",closeNew);
$("createNovel").addEventListener("click",async function(){
  const title=$("newTitle").value.trim();
  if(!title)return toast("请填写书名","warn");
  try{
    let sb={};const raw=$("newBible").value.trim();
    if(raw){sb=JSON.parse(raw);if(!sb||typeof sb!=="object"||Array.isArray(sb))throw Error("世界观必须是 JSON 对象");}
    await api("/api/novels",{method:"POST",body:JSON.stringify({title:title,genre:$("newGenre").value.trim(),volume:$("newVolume").value.trim(),storyBible:sb})});
    $("newTitle").value="";$("newGenre").value="";$("newVolume").value="";$("newBible").value="";
    closeNew();toast("小说《"+title+"》已创建","ok");
    await refresh(true);
  }catch(e){toast("创建失败："+e.message,"err");}
});
$("modal").addEventListener("mousedown",function(e){if(e.target.id==="modal")closeModal();});

/* ---------------- boot ---------------- */
refresh(true);
schedule(3000);
