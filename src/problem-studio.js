import { ContestError, contestActor } from './contests.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const UUID = /^[a-f0-9]{32}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.(?:in|out|ans)$/i;
const HASH = /^[a-f0-9]{64}$/;
export const LEVELS = ['未评定','入门','普及-','普及/提高-','普及+/提高','提高+/省选-','省选/NOI-','NOI/NOI+'];
const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const home = '/contest-management';
const fail = (message,status=400) => { throw new ContestError(message,status); };
const num = (x,min,max) => Number.isSafeInteger(x) && x>=min && x<=max;
const string = (x,max) => typeof x==='string' && x.length<=max;
const bytes = new TextEncoder();
export const studioSchema = [
  `CREATE TABLE IF NOT EXISTS studio_drafts (
    id TEXT PRIMARY KEY, contest TEXT, owner TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1,
    data TEXT NOT NULL, prepared TEXT, tested TEXT, attached TEXT, published TEXT, updated INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS studio_drafts_contest ON studio_drafts(contest,updated DESC)',
  `CREATE TABLE IF NOT EXISTS studio_bank (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, draft TEXT UNIQUE NOT NULL, problem TEXT NOT NULL,
    title TEXT NOT NULL, level TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS studio_bank_pid ON studio_bank(lower(json_extract(problem,'$.hydroPid')))",
  'CREATE TABLE IF NOT EXISTS studio_bank_completed (contest TEXT PRIMARY KEY, imported INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS studio_base_ratings (id TEXT PRIMARY KEY, level TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS studio_contests_end ON contests(published,ends)',
];
function contestAccess(store,slug,actor) {
  if (!actor) fail('请先登录。',401);
  if (!slug) { if(!actor.root && !actor.contestAdmin) fail('只有站主或全站比赛管理可以建立独立题库题目。',403); return null; }
  const c=store.row('SELECT * FROM contests WHERE slug=?',slug);
  if(!c) fail('比赛不存在。',404);
  if(!actor.root && !actor.contestAdmin && c.organizer!==actor.id && !store.row('SELECT 1 FROM contest_staff WHERE contest=? AND actor=?',slug,actor.id)) fail('只有本场比赛的指定管理可以操作。',403);
  return c;
}
function getDraft(store,id,actor) {
  if(!UUID.test(id || '')) fail('题目不存在。',404);
  const row=store.row('SELECT * FROM studio_drafts WHERE id=?',id);
  if(!row) fail('题目不存在。',404);
  const contest=contestAccess(store,row.contest,actor);
  return {...row,data:JSON.parse(row.data),prepared:row.prepared?JSON.parse(row.prepared):null,tested:row.tested?JSON.parse(row.tested):null,canRate:Boolean(actor.root),contestInfo:contest?{slug:contest.slug,title:contest.title,starts:contest.starts,ends:contest.ends,published:contest.published}:null};
}
function checkRevision(d,rev,mutable=true) {
  if(d.rev!==rev) fail('题目已被其他管理修改，请刷新后重试。',409);
  if(mutable && (d.attached||d.published)) fail('题目已加入比赛或题库，数据版本已锁定，避免改变历史成绩。',409);
}
function normalize(data) {
  if(!data||!string(data.title,120)||!data.title.trim()||!string(data.statement,50000)||!string(data.standard,32768)||
    !LEVELS.includes(data.level)||!num(data.time,50,30000)||!num(data.memory,16,1024)||
    !Array.isArray(data.cases)||data.cases.length>200) fail('题目信息不完整，或超过允许的长度/资源限制。');
  const seen=new Set();
  const cases=data.cases.map(c=>{
    if(!c||!FILE.test(c.input)||!/\.in$/i.test(c.input)||!FILE.test(c.output)||!/\.(out|ans)$/i.test(c.output)||
      seen.has(c.input)||seen.has(c.output)||!num(c.score,0,100)||!num(c.group,0,200)) fail('测试点名称、分值或分组无效。');
    seen.add(c.input); seen.add(c.output);
    return {input:c.input,output:c.output,score:c.score,group:c.group};
  });
  return {title:data.title.trim(),statement:data.statement,level:data.level,time:data.time,memory:data.memory,standard:data.standard,cases};
}
function ready(d) {
  if(!d.data.statement.trim()||!d.data.standard.trim()||!d.data.cases.length||
    d.data.cases.reduce((s,c)=>s+c.score,0)!==100) fail('请完善题面、标程及测试点，并使总分为 100。');
}
function bankProblem(d,id) {
  return {id,hydroPid:d.prepared.pid,title:d.data.title,level:d.data.level,statement:d.data.statement,samples:[],time:d.data.time,memory:d.data.memory};
}
function locked(d) { return Boolean(d.attached||d.published); }
function checkPrepared(d) {
  ready(d);
  if(!d.prepared||d.prepared.rev!==d.rev||d.tested?.rev!==d.rev||d.tested?.pid!==d.prepared.pid||d.tested?.score!==100) fail('请先同步此版本到 Hydro，并让标程获得 100 分。',409);
}
// Import only published, completed contests. The bank reads trigger this
// once per contest; no recurring polling or external judge calls are needed.
function bankId(seq) { return 'P'+(1001+seq); }
function baseLevel(store) { return store.row('SELECT level FROM studio_base_ratings WHERE id=?','P1001')?.level || '入门'; }
function existingBankId(store,pid) {
  if(pid.toLowerCase()==='p1001')return 'P1001';
  const row=store.row("SELECT seq FROM studio_bank WHERE lower(json_extract(problem,'$.hydroPid'))=lower(?) ORDER BY seq LIMIT 1",pid);
  return row?bankId(row.seq):null;
}
function insertBank(store,key,problem) {
  const existing=existingBankId(store,problem.hydroPid);
  if(existing)return existing;
  store.sql.exec('INSERT INTO studio_bank(draft,problem,title,level) VALUES(?,?,?,?)',key,'{}',problem.title,problem.level);
  const seq=store.row('SELECT seq FROM studio_bank WHERE draft=?',key).seq, id=bankId(seq);
  store.sql.exec('UPDATE studio_bank SET problem=? WHERE seq=?',JSON.stringify({...problem,id}),seq);
  return id;
}
function synchronizeCompleted(store) {
  const now=Date.now();
  const completed=store.rows('SELECT slug,tasks FROM contests c WHERE published=1 AND ends<=? AND NOT EXISTS (SELECT 1 FROM studio_bank_completed b WHERE b.contest=c.slug) ORDER BY ends,slug',now);
  for(const c of completed)store.ctx.storage.transactionSync(()=>{
    let pending=false;
    for(const task of JSON.parse(c.tasks)){
      if(!task.hydroPid||!task.title)continue;
      const draft=task.studioDraft?store.row('SELECT * FROM studio_drafts WHERE id=? AND contest=? AND attached=?',task.studioDraft,c.slug,task.id):null;
      const data=draft&&JSON.parse(draft.prepared||'null')?.pid===task.hydroPid?JSON.parse(draft.data):null;
      let id=existingBankId(store,task.hydroPid);
      if(!id){
        const seq=/^P[1-9][0-9]{3,10}$/.test(task.id)?Number(task.id.slice(1))-1001:0;
        const source=seq>0?store.row('SELECT problem FROM studio_bank WHERE seq=?',seq):null;
        const fallback=source?JSON.parse(source.problem):null;
        const statement=task.statementOverride||data?.statement||fallback?.statement;
        // Missing statements must never create unusable public problems.
        if(!statement?.trim()){pending=true;continue;}
        id=insertBank(store,data?draft.id:'contest:'+c.slug+':'+task.id,{
          hydroPid:task.hydroPid,title:task.title,level:'未评定',
          statement,samples:task.statementOverride||data?[]:fallback?.samples||[],
          time:task.time||data?.time||fallback?.time||null,memory:task.memory||data?.memory||fallback?.memory||null,
        });
      }
      if(data&&!draft.published)store.sql.exec('UPDATE studio_drafts SET published=?,updated=? WHERE id=?',id,now,draft.id);
    }
    if(!pending)store.sql.exec('INSERT OR IGNORE INTO studio_bank_completed(contest,imported) VALUES(?,?)',c.slug,now);
  });
}
export function storedStudio(store,action,args) {
  if(action==='bank-list') {
    synchronizeCompleted(store);
    const entries=store.rows("SELECT seq,title,level,json_extract(problem,'$.hydroPid') hydroPid FROM studio_bank ORDER BY seq").map(r=>({id:bankId(r.seq),title:r.title,level:r.level,hydroPid:r.hydroPid}));
    return args.includeBase?[{id:'P1001',level:baseLevel(store)},...entries]:entries;
  }
  if(action==='bank-get') {
    synchronizeCompleted(store);
    if(args.id==='P1001'&&args.includeBase)return {level:baseLevel(store)};
    const seq=Number(String(args.id).slice(1))-1001;
    if(!/^P[1-9][0-9]{3,10}$/.test(args.id||'')||!Number.isSafeInteger(seq)||seq<1)return null;
    const row=store.row('SELECT problem FROM studio_bank WHERE seq=?',seq);
    return row?JSON.parse(row.problem):null;
  }
  const actor=contestActor(store,args.actor);
  if(!actor) fail('请先登录。',401);
  if(action==='bank-rate'){
    if(!actor.root)fail('只有站主可以评定题目难度。',403);
    if(!LEVELS.includes(args.level))fail('无效的难度。');
    synchronizeCompleted(store);
    if(args.id==='P1001'){
      store.sql.exec('INSERT INTO studio_base_ratings(id,level) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET level=excluded.level',args.id,args.level);
    }else{
      if(!/^P[1-9][0-9]{3,10}$/.test(args.id||''))fail('题目不存在。',404);
      const seq=Number(args.id.slice(1))-1001;
      const row=store.row('SELECT problem FROM studio_bank WHERE seq=?',seq);
      if(!row)fail('题目不存在。',404);
      store.sql.exec('UPDATE studio_bank SET level=?,problem=? WHERE seq=?',args.level,JSON.stringify({...JSON.parse(row.problem),level:args.level}),seq);
    }
    return {level:args.level};
  }
  if(action==='list') {
    synchronizeCompleted(store);
    const contests=store.rows(`SELECT slug,title,starts,ends,published FROM contests c WHERE ?=1 OR organizer=? OR EXISTS (SELECT 1 FROM contest_staff s WHERE s.contest=c.slug AND s.actor=?) ORDER BY starts DESC`,Number(actor.root || actor.contestAdmin),actor.id,actor.id);
    const manage=args.contest||null;
    const selected=manage?contestAccess(store,manage,actor):null;
    const records=store.rows(`SELECT id,contest,rev,attached,published,updated,json_extract(data,'$.title') title FROM studio_drafts WHERE contest IS ? ORDER BY updated DESC LIMIT 200`,manage);
    return {root:Boolean(actor.root),contests,tasks:selected?JSON.parse(selected.tasks).map(t=>({id:t.id,title:t.title,studioDraft:t.studioDraft})):[],drafts:manage||actor.contestAdmin?records:[],canCreateBank:Boolean(actor.contestAdmin),canManage:actor.root||actor.contestAdmin||contests.length>0};
  }
  if(action==='task-get' || action==='task-save') {
    const c=contestAccess(store,args.contest,actor);
    if(!c)fail('比赛不存在。',404);
    const tasks=JSON.parse(c.tasks), task=tasks.find(t=>t.id===args.task);
    if(!task)fail('题目不存在。',404);
    if(action==='task-get')return {task,contest:c.slug,title:c.title,updated:c.updated};
    if(c.updated!==args.updated)fail('比赛已被其他管理修改，请刷新。',409);
    if(!string(args.title,120)||!args.title.trim()||!string(args.statement,50000)||!args.statement.trim())fail('标题或题面无效。');
    task.title=args.title.trim();task.statementOverride=args.statement;
    const serialized=JSON.stringify(tasks);
    if(bytes.encode(serialized).byteLength>1500000)fail('比赛题面总长度超限。',413);
    store.sql.exec('UPDATE contests SET tasks=?,updated=? WHERE slug=?',serialized,Math.max(Date.now(),c.updated+1),c.slug);
    return {};
  }
  if(action==='create') {
    const c=contestAccess(store,args.contest||null,actor);
    const id=crypto.randomUUID().replace(/-/g,'');
    const data=normalize({title:'未命名题目',statement:'## 题目描述\n\n\n## 输入格式\n\n\n## 输出格式\n\n\n## 数据范围\n',level:LEVELS[0],time:1000,memory:256,standard:'',cases:[]});
    store.sql.exec('INSERT INTO studio_drafts(id,contest,owner,data,updated) VALUES(?,?,?,?,?)',id,c?.slug??null,actor.id,JSON.stringify(data),Date.now());
    return {id};
  }
  if(action==='get'||action==='publish')synchronizeCompleted(store);
  const d=getDraft(store,args.id,actor);
  if(action==='get') return d;
  if(action==='save') {
    checkRevision(d,args.rev);
    const data=normalize(actor.root?args.data:{...args.data,level:d.data.level});
    store.sql.exec('UPDATE studio_drafts SET data=?, rev=rev+1, prepared=NULL,tested=NULL,updated=? WHERE id=?',JSON.stringify(data),Date.now(),d.id);
    return {rev:d.rev+1};
  }
  if(action==='invalidate') {
    checkRevision(d,args.rev);
    store.sql.exec('UPDATE studio_drafts SET rev=rev+1,prepared=NULL,tested=NULL,updated=? WHERE id=?',Date.now(),d.id);
    return {rev:d.rev+1};
  }
  if(action==='prepare') {
    checkRevision(d,args.rev);
    ready(d);
    if(!HASH.test(args.hash||''))fail('测试数据版本无效。');
    const pid='BST'+d.id.toUpperCase()+'R'+d.rev;
    if(d.prepared && d.prepared.hash!==args.hash) fail('测试数据已变化，请重新刷新并保存。',409);
    const prepared={rev:d.rev,pid,hash:args.hash};
    store.sql.exec('UPDATE studio_drafts SET prepared=?,updated=? WHERE id=?',JSON.stringify(prepared),Date.now(),d.id);
    return {prepared,data:d.data};
  }
  if(action==='tested') {
    checkRevision(d,args.rev);
    if(!d.prepared||d.prepared.pid!==args.pid||args.score!==100||args.status!==1) fail('标程未通过全部测试点。',409);
    store.sql.exec('UPDATE studio_drafts SET tested=?,updated=? WHERE id=?',JSON.stringify({rev:d.rev,pid:args.pid,score:100}),Date.now(),d.id);
    return {};
  }
  if(action==='attach') {
    checkRevision(d,args.rev,false);
    if(d.attached) return {task:d.attached};
    if(!d.contest) fail('独立题目不能直接加入没有指定的比赛。');
    const contest=contestAccess(store,d.contest,actor);
    if(contest.published && Date.now()>=contest.starts) fail('已经开始的比赛不能增加或替换题目。',409);
    checkPrepared(d);
    const tasks=JSON.parse(contest.tasks);
    const id=LABELS.split('').find(x=>!tasks.some(t=>t.id===x));
    if(!id||tasks.length>=52)fail('本场比赛已达到 52 题上限。');
    const task={id,hydroPid:d.prepared.pid,title:d.data.title,statementOverride:d.data.statement,time:d.data.time,memory:d.data.memory,studioDraft:d.id};
    if(bytes.encode(JSON.stringify([...tasks,task])).byteLength>1500000)fail('比赛题面总长度超限。',413);
    store.ctx.storage.transactionSync(()=>{
      store.sql.exec('UPDATE contests SET tasks=?,updated=? WHERE slug=?',JSON.stringify([...tasks,task]),Math.max(Date.now(),contest.updated+1),contest.slug);
      store.sql.exec('UPDATE studio_drafts SET attached=?,updated=? WHERE id=?',id,Date.now(),d.id);
    });
    return {task:id};
  }
  if(action==='publish') {
    checkRevision(d,args.rev,false);
    if(d.published)return {id:d.published};
    if(d.contest) {
      const c=contestAccess(store,d.contest,actor);
      if(!c.published||Date.now()<c.ends) fail('为防止泄题，指定比赛的题目必须等比赛结束后才能公开到主题库。',409);
    }
    checkPrepared(d);
    let id;
    store.ctx.storage.transactionSync(()=>{
      id=insertBank(store,d.id,bankProblem(d,null));
      store.sql.exec('UPDATE studio_drafts SET published=?,updated=? WHERE id=?',id,Date.now(),d.id);
    });
    return {id};
  }
  fail('操作不存在。',404);
}

// Worker only: the judge bridge is never called by an unauthenticated browser.
export async function studioStore(env,action,args={}) {
  if(!env.COMMUNITY_STORE)fail('题目管理数据库尚未配置。',503);
  const stub=env.COMMUNITY_STORE.get(env.COMMUNITY_STORE.idFromName('records'));
  const result=await stub.fetch('https://community.internal/records/studio-'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)});
  const data=await result.json();
  if(!result.ok)fail(data.error||'题目管理暂不可用。',result.status);
  return data;
}
async function bridge(settings,path,body=null) {
  if(!settings)fail('评测服务尚未配置。',503);
  const route='/studio/v1/'+path;
  const method=body===null?'GET':'POST';
  const raw=body===null?new Uint8Array():body instanceof Uint8Array?body:bytes.encode(JSON.stringify(body));
  const toHex=a=>[...new Uint8Array(a)].map(x=>x.toString(16).padStart(2,'0')).join('');
  const timestamp=String(Math.floor(Date.now()/1000));
  const hash=toHex(await crypto.subtle.digest('SHA-256',raw));
  const key=await crypto.subtle.importKey('raw',Uint8Array.from(settings.secret.match(/../g),x=>parseInt(x,16)),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=toHex(await crypto.subtle.sign('HMAC',key,bytes.encode([method,route,timestamp,hash].join('\n'))));
  let response;
  try {response=await fetch(new URL(route,settings.url),{method,headers:{'X-Studio-Time':timestamp,'X-Studio-Signature':signature,'X-Studio-Content-SHA256':hash,'Content-Type':'application/octet-stream'},body:method==='POST'?raw:undefined,redirect:'manual',signal:AbortSignal.timeout(25000)});}
  catch{fail('无法连接 Hydro 题目管理服务。',502);}
  let result;
  try{result=await response.json();}catch{fail('Hydro 题目管理服务尚未启用或返回异常。',502);}
  if(!response.ok)fail(typeof result.error==='string'?result.error.slice(0,300):'Hydro 题目管理服务拒绝了请求。',response.status>=400&&response.status<500?response.status:502);
  return result;
}
async function readBinary(request,max=32*1024*1024) {
  if(Number(request.headers.get('Content-Length'))>max)fail('文件超过 32 MiB。',413);
  if(!request.body)fail('没有文件。');
  const chunks=[]; let size=0;
  const reader=request.body.getReader();
  try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>max){await reader.cancel();fail('文件超过 32 MiB。',413);}chunks.push(value);}}
  finally{reader.releaseLock();}
  const result=new Uint8Array(size);let offset=0;for(const part of chunks){result.set(part,offset);offset+=part.length;}return result;
}

export async function studioRoute(request,env,user,actor,tools) {
  const url=new URL(request.url),path=url.pathname.replace(/\/$/,'');
  if(path!==home&&!path.startsWith(home+'/')&&!path.startsWith('/api/studio/'))return null;
  if(!actor){if(request.method==='GET'&&path.startsWith(home))return tools.redirect('/login');fail('请先登录。',401);}
  const settings=tools.hydroSettings(env);
  const store=(action,args={})=>studioStore(env,action,{...args,actor});
  if(path==='/api/studio/bank-rate'&&request.method==='POST'){
    if(!actor.root)fail('只有站主可以评定题目难度。',403);
    const data=await tools.readJson(request,2048);
    await tools.enforceRate(request,env,'studio-rating',35,user);
    return tools.json(await store('bank-rate',{id:data.id,level:data.level}));
  }
  if(path===home&&request.method==='GET'){
    const slug=url.searchParams.get('contest')||null;
    const list=await store('list',{contest:slug});
    if(!list.canManage)fail('你没有被指定为比赛管理。',403);
    return tools.html(tools.layout({title:'比赛管理',user,active:'studio',body:dashboard(list,slug),community:true,wide:true}));
  }
  const existing=/^\/contest-management\/contests\/([a-z0-9-]+)\/tasks\/([A-Za-z0-9_-]+)$/.exec(path);
  if(existing&&request.method==='GET'){
    const info=await store('task-get',{contest:existing[1],task:existing[2]});
    if(!info.task.statementOverride&&tools.getProblem)info.task.statementOverride=(await tools.getProblem(info.task.id))?.statement||'';
    return tools.html(tools.layout({title:'编辑已有赛题',user,active:'studio',math:true,community:true,wide:true,body:existingEditor(info)}));
  }
  if(path==='/api/studio/task-save'&&request.method==='POST'){
    const data=await tools.readJson(request,400000);
    await tools.enforceRate(request,env,'studio-write',35,user);
    return tools.json(await store('task-save',{contest:data.contest,task:data.task,updated:data.updated,title:data.title,statement:data.statement}));
  }
  const edit=new RegExp('^'+home+'/([a-f0-9]{32})$').exec(path);
  if(edit&&request.method==='GET'){
    const d=await store('get',{id:edit[1]});
    return tools.html(tools.layout({title:d.data.title+' · 题目编辑',user,active:'studio',body:editor(d),community:true,wide:true,math:true}));
  }
  if(path==='/api/studio/create'&&request.method==='POST'){
    const data=await tools.readJson(request,1024);
    await tools.enforceRate(request,env,'studio-create',8,user);
    return tools.json(await store('create',{contest:data.contest||null}));
  }
  const match=/^\/api\/studio\/([a-f0-9]{32})\/(save|files|upload|file|prepare|status|test|result|attach|publish)(?:\/([A-Za-z0-9_.-]+))?$/.exec(path);
  if(!match)fail('页面不存在。',404);
  const [,id,action,name]=match;
  const d=await store('get',{id}); // check contest membership on every operation.
  if(name && !['upload','file'].includes(action))fail('操作不存在。',404);
  if(request.method==='GET'){
    if(['files','file','status','result'].includes(action))await tools.enforceRate(request,env,'studio-query',70,user);
    if(action==='files')return tools.json(await bridge(settings,id+'/files'));
    if(action==='file'&&FILE.test(name||''))return tools.json(await bridge(settings,id+'/file/'+name));
    if(action==='status')return tools.json(d.prepared?await bridge(settings,id+'/status/'+d.prepared.pid):{state:'none'});
    if(action==='result'){
      const receipt=url.searchParams.get('receipt')||'';
      if(!settings||!d.prepared||receipt.length!==68)fail('试判记录不存在。',404);
      const result=await tools.resultFromHydro(settings,user,d.prepared.pid,receipt,false,'studio:'+id+':'+d.rev);
      if(!result)fail('试判记录不存在。',404);
      if(!result.pending&&result.status===1&&result.score===100)await store('tested',{id,rev:d.rev,pid:d.prepared.pid,score:100,status:1});
      return tools.json(result);
    }
    fail('操作不存在。',404);
  }
  if(request.method!=='POST')fail('不支持此操作。',405);
  await tools.enforceRate(request,env,action==='upload'||action==='file'?'studio-upload':'studio-write',action==='upload'||action==='file'?60:35,user);
  if(action==='upload'||action==='file'){
    if(!FILE.test(name||'')&&!(action==='upload'&&name==='test.zip'))fail('仅允许 .in/.out/.ans 或 test.zip。');
    const rev=Number(url.searchParams.get('rev'));
    checkRevision(d,rev);
    const raw=await readBinary(request,action==='file'?1024*1024:32*1024*1024);
    // Reserve the next revision before the remote mutation. Any failed request leaves the old trial invalid.
    const next=await store('invalidate',{id,rev});
    let files;
    try{files=await bridge(settings,id+'/upload/'+name,raw);}catch(error){fail(error.message+'（草稿版本已更新，请刷新后重试。）',error.status||502);}
    return tools.json({...next,...files});
  }
  const data=await tools.readJson(request,400000);
  if(action==='save')return tools.json(await store('save',{id,rev:data.rev,data:data.data}));
  if(action==='prepare'){
    checkRevision(d,data.rev);ready(d);
    const manifest=await bridge(settings,id+'/files');
    const names=new Set(manifest.files.map(x=>x.name));
    if(d.data.cases.some(c=>!names.has(c.input)||!names.has(c.output)))fail('存在缺少输入或答案文件的测试点。');
    const {prepared,data:fields}=await store('prepare',{id,rev:d.rev,hash:manifest.hash});
    return tools.json(await bridge(settings,id+'/prepare/'+prepared.pid,{...fields,standard:undefined,hash:prepared.hash}));
  }
  if(action==='test'){
    checkRevision(d,data.rev);ready(d);
    if(!d.prepared)fail('请先同步数据。');
    const info=await bridge(settings,id+'/status/'+d.prepared.pid);
    if(info.state!=='ready'||(await bridge(settings,id+'/files')).hash!==d.prepared.hash)fail('Hydro 尚未完成导入，或测试数据已变化。',409);
    await tools.enforceRate(request,env,'judge-submit',6,user);
    const receipt=await tools.submitToHydro(settings,user,d.prepared.pid,d.data.standard,settings.language,'studio:'+id+':'+d.rev);
    return tools.json({receipt});
  }
  if(action==='attach'||action==='publish'){
    checkRevision(d,data.rev,false);
    if((action==='attach'&&d.attached)||(action==='publish'&&d.published))return tools.json(await store(action,{id,rev:d.rev}));
    checkPrepared(d);
    const info=await bridge(settings,id+'/status/'+d.prepared.pid);
    if(info.state!=='ready'||(await bridge(settings,id+'/files')).hash!==d.prepared.hash)fail('Hydro 的此版本暂不可用，或测试数据已变化。',409);
    return tools.json(await store(action,{id,rev:d.rev}));
  }
  fail('操作不存在。',404);
}

const style=`<style>
.studio{max-width:1360px;margin:22px auto;color:var(--ink,#263347);font-size:15px}
.studio a{color:var(--link,#096b87);font-weight:650}
.studio h1,.studio h2,.studio h3{color:inherit;margin:0 0 12px}
.studio-header,.studio-panel{background:var(--paper,#f8f7f1);border:1px solid var(--line,#b6bac0);border-radius:10px;padding:20px;margin-bottom:14px;box-shadow:0 4px 14px #030b1420}
.studio-header{display:flex;align-items:center;justify-content:space-between;gap:14px;border-left:5px solid #38bfc2}
.studio-header h1{margin:0;font-size:1.7rem}
.studio p{line-height:1.6;margin:8px 0}
.studio-grid{display:grid;grid-template-columns:minmax(0,230px) minmax(0,1fr);gap:14px;align-items:start}
.studio-menu{display:grid;gap:7px}.studio-menu a{display:block;padding:10px 12px;border-radius:6px;text-decoration:none}
.studio-menu a[aria-current]{background:#13758a;color:#fff}
.studio-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.studio label{display:grid;gap:6px;font-weight:600}
.studio input:not([type=checkbox]),.studio textarea,.studio select{box-sizing:border-box;width:100%;background:var(--paper,#fff);color:var(--ink,#263347);border:1px solid #8492a0;border-radius:5px;padding:9px;font:inherit;min-width:0}
.studio textarea{resize:vertical;font-family:var(--font-mono,monospace);line-height:1.55;tab-size:4;white-space:pre-wrap}
.studio input[type=file]{max-width:350px}
.studio button{border:1px solid #14687c;border-radius:5px;background:#147d90;color:white;font:inherit;font-weight:650;padding:8px 14px;cursor:pointer}
.studio button.secondary{background:var(--paper,#fff);color:var(--ink,#263347);border-color:#8093a0}
.studio button:disabled{opacity:.5;cursor:not-allowed}
.studio .studio-note{color:var(--ink,#263347);opacity:.8;font-size:.89rem}
.studio-fields{display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:12px;margin-bottom:16px}
.studio-tabs{display:flex;gap:6px;margin-bottom:14px;border-bottom:1px solid #8a9aa5;padding-bottom:9px;flex-wrap:wrap}
.studio-tabs button[aria-selected=true]{background:#147d90;color:#fff}
.studio-panes{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.studio-preview{border:1px solid #8b9aa4;padding:12px;border-radius:5px;min-height:200px;max-height:650px;overflow:auto;overflow-wrap:anywhere}
.studio-table{width:100%;border-collapse:collapse;text-align:left}
.studio-table th,.studio-table td{border-bottom:1px solid #8f9ca65e;padding:8px;vertical-align:middle}
.studio-table input{min-width:65px!important;max-width:110px}
.studio table button{font-size:13px;padding:6px 9px}
.studio table td:first-child{overflow-wrap:anywhere}
.studio-scroll{overflow-x:auto}
.studio-status{padding:10px 12px;border-radius:5px;border:1px solid #3b9ca5;margin:12px 0;white-space:pre-wrap}
.studio-status.error{border-color:#d55345;color:inherit;background:#da554516}
.studio [hidden]{display:none!important}
.studio-badge{border:1px solid #8195a1;padding:4px 8px;border-radius:16px;font-size:.85rem}
.studio-detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
@media(max-width:850px){.studio-grid,.studio-panes,.studio-detail-grid{grid-template-columns:1fr}.studio-fields{grid-template-columns:1fr 1fr}.studio-header{align-items:flex-start;flex-direction:column}}
</style>`;
function safeJson(data){return JSON.stringify(data).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');}
function dashboard(list,slug){
  const contest=list.contests.find(c=>c.slug===slug);
  const heading=contest?contest.title:'主题库 · 独立题目';
  return style+`<section class="studio"><header class="studio-header"><div><h1>比赛管理</h1><p class="studio-note">管理赛题、测试数据及题库发布</p></div><a href="/contests">返回比赛</a></header>
    <div class="studio-grid"><aside class="studio-panel studio-menu"><h2>我的管理范围</h2>
      <a href="${home}" ${!slug?'aria-current="page"':''}>题目工作台</a>
      ${list.contests.map(c=>`<a href="${home}?contest=${esc(c.slug)}" ${slug===c.slug?'aria-current="page"':''}>${esc(c.title)}</a>`).join('')}
    </aside><div><section class="studio-panel"><div class="studio-toolbar"><h2>${esc(heading)}</h2>
      ${slug||list.canCreateBank?'<button id="studio-new">＋ 新建题目</button>':''}
      ${contest?`<a href="/contests/${esc(slug)}/problems">比赛题目列表 ↗</a>`:''}</div>
      <p id="studio-dashboard-status" role="status"></p>
      ${list.drafts.length?`<div class="studio-scroll"><table class="studio-table"><thead><tr><th>题目名称</th><th>版本</th><th>状态</th><th>操作</th></tr></thead><tbody>${list.drafts.map(d=>`<tr><td><a href="${home}/${d.id}">${esc(d.title)}</a></td><td>${d.rev}</td><td>${d.published?'已发布 '+esc(d.published):d.attached?'已加入比赛 '+esc(d.attached):'草稿'}</td><td><a href="${home}/${d.id}">编辑 / 管理</a></td></tr>`).join('')}</tbody></table></div>`:'<p class="studio-note">暂无题目草稿。</p>'}
      </section>
      ${contest?`<section class="studio-panel"><h2>已有赛题</h2><div class="studio-scroll"><table class="studio-table"><thead><tr><th>题号</th><th>题目</th><th>操作</th></tr></thead><tbody>${list.tasks.map(t=>`<tr><td>${esc(t.id)}</td><td>${esc(t.title)}</td><td><a href="${home}/contests/${esc(slug)}/tasks/${esc(t.id)}">编辑题面</a> ${t.studioDraft?` · <a href="${home}/${esc(t.studioDraft)}">数据管理</a>`:''}</td></tr>`).join('')}</tbody></table></div></section>`:''}
      </div></div></section>
    <script>(()=>{const b=document.getElementById('studio-new');if(!b)return;b.onclick=async()=>{b.disabled=true;try{const r=await fetch('/api/studio/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contest:${safeJson(slug)}})});if(!r.ok)throw Error(await r.text());location.href='${home}/'+(await r.json()).id;}catch(e){document.getElementById('studio-dashboard-status').textContent=e.message;b.disabled=false;}}})();</script>`;
}
function editor(d){
  const frozen=locked(d);
  const disabled=frozen?'disabled':'';
  return style+`<section class="studio" id="studio">
    <header class="studio-header"><div><h1>${esc(d.data.title)}</h1><p class="studio-note">${esc(d.contestInfo?.title||'独立题目')} · 版本 <span id="studio-rev">${d.rev}</span> · ${frozen?'已锁定数据版本':'未公开草稿'}</p></div>
      <a href="${home}${d.contest?'?contest='+encodeURIComponent(d.contest):''}">返回比赛管理</a></header>
    <section class="studio-panel">
      <div class="studio-fields">
        <label>题目名称<input id="st-title" maxlength="120" value="${esc(d.data.title)}" ${disabled}></label>
        <label>难度（站主评定）<select id="st-level" ${frozen||!d.canRate?'disabled':''}>${LEVELS.map(l=>`<option ${l===d.data.level?'selected':''}>${esc(l)}</option>`).join('')}</select></label>
        <label>时间限制 (ms)<input id="st-time" type="number" min="50" max="30000" value="${d.data.time}" ${disabled}></label>
        <label>内存限制 (MiB)<input id="st-memory" type="number" min="16" max="1024" value="${d.data.memory}" ${disabled}></label>
      </div>
      <nav class="studio-tabs" role="tablist">
        ${['题面编辑','测试数据与分值','标准程序','评测和发布'].map((t,i)=>`<button class="secondary" role="tab" data-tab="${i}" aria-selected="${i===0}">${t}</button>`).join('')}
      </nav>
      <div data-pane="0"><div class="studio-toolbar"><strong>Markdown / LaTeX</strong>
        <button id="st-preview-btn" class="secondary">刷新预览</button>
        <button id="st-sample" class="secondary" ${disabled}>插入样例</button></div>
        <div class="studio-panes"><label>题面源码<textarea id="st-statement" rows="22" maxlength="50000" spellcheck="false" ${disabled}>${esc(d.data.statement)}</textarea></label>
        <div><strong>题面预览</strong><article id="st-preview" class="studio-preview prose"></article></div></div>
      </div>
      <div data-pane="1" hidden>
        <h2>测试数据</h2><p class="studio-note">上传 test.zip 或 .in/.out/.ans 文件（单次 ≤32 MiB，解包后每题 ≤128 MiB）。同名输入和答案自动配对。ZIP 内已有的 config 不直接执行，以下设置生成评测配置。</p>
        <div class="studio-toolbar"><input id="st-upload" type="file" accept=".zip,.in,.out,.ans" multiple ${disabled}><button id="st-upload-btn" ${disabled}>上传数据</button><button id="st-list" class="secondary">刷新文件</button></div>
        <div id="st-files" class="studio-scroll"></div>
        <div class="studio-detail-grid" id="st-file-editor" hidden><label>编辑文件 <span id="st-filename"></span><textarea id="st-file-body" rows="10" spellcheck="false" ${disabled}></textarea></label><div><button id="st-save-file" ${disabled}>保存文件</button><button id="st-close-file" class="secondary">关闭</button></div></div>
        <h2 style="margin-top:20px">测试点配置</h2><p class="studio-note">分组填 0 表示独立计分；相同非零分组内全部通过才得该组各点分值之和。</p>
        <div class="studio-toolbar"><button id="st-autopair" class="secondary" ${disabled}>自动配对测试点</button><button id="st-equal" class="secondary" ${disabled}>均分 100 分</button><strong>总分：<span id="st-total">0</span> / 100</strong></div>
        <div class="studio-scroll"><table class="studio-table"><thead><tr><th>输入文件</th><th>答案文件</th><th>分值</th><th>捆绑组</th><th></th></tr></thead><tbody id="st-cases"></tbody></table></div>
      </div>
      <div data-pane="2" hidden><label>标准程序（C++17）<textarea id="st-standard" rows="22" maxlength="32768" spellcheck="false" ${disabled}>${esc(d.data.standard)}</textarea></label><p class="studio-note">标程只会通过 Hydro 沙箱运行，不会公开给参赛选手。</p></div>
      <div data-pane="3" hidden>
        <h2>评测版本</h2><p>先保存题目、同步测试数据，再提交标程。标程取得 100 分后可正式发布。</p>
        <div class="studio-toolbar"><button id="st-prepare" ${disabled}>同步到 Hydro</button><button id="st-status-btn" class="secondary">查询同步状态</button><button id="st-test" ${disabled}>提交标程</button></div>
        <p id="st-hydro" role="status">${d.tested?'标程已通过（100 分）':d.prepared?'此版本已发起同步':'尚未同步'}</p>
        <div id="st-result" class="studio-scroll"></div>
        <h2>发布</h2><div class="studio-toolbar">
          ${d.contest&&!d.attached?`<button id="st-attach">加入本场比赛</button>`:d.attached?`<a href="/contests/${esc(d.contest)}/problems/${esc(d.attached)}">已加入比赛 · ${esc(d.attached)}</a>`:''}
          ${d.published?`<a href="/problems/${esc(d.published)}">已发布 · ${esc(d.published)}</a>`:'<button id="st-publish">发布到主题库</button>'}
        </div><p class="studio-note">${d.contest?'比赛开始前可以加入赛题；公开比赛结束后，赛题将自动进入主题库。':'发布后会分配新题号。'} 发布或加入比赛会锁定数据版本，以保护历史提交。</p>
      </div>
      <div class="studio-status" id="st-status" role="status" hidden></div>
      <div class="studio-toolbar"><button id="st-save" ${disabled}>保存题目草稿</button><span id="st-dirty" class="studio-note"></span></div>
    </section></section>
    <script id="st-init" type="application/json">${safeJson({id:d.id,rev:d.rev,cases:d.data.cases,frozen})}</script>
    <script>${clientScript}</script>`;
}
const clientScript=String.raw`(()=>{
const $=id=>document.getElementById(id);
const init=JSON.parse($('st-init').textContent),base='/api/studio/'+init.id+'/';
let rev=init.rev,cases=init.cases,files=[],dirty=false,busy=false,editedFile='';
function status(text,error=false){const el=$('st-status');el.textContent=text;el.hidden=!text;el.classList.toggle('error',error);}
function mark(){if(!init.frozen){dirty=true;$('st-dirty').textContent='有未保存修改';}}
function setRev(n){rev=n;$('studio-rev').textContent=n;}
async function api(path,data,raw=false){
 const opts=data===undefined?{}:{method:'POST',headers:{'Content-Type':raw?'application/octet-stream':'application/json'},body:raw?data:JSON.stringify(data)};
 const r=await fetch(base+path,opts);
 if(!r.ok)throw Error((await r.text()).slice(0,500));
 return r.json();
}
async function run(fn){if(busy)return;busy=true;const buttons=[...document.querySelectorAll('#studio button:not(:disabled)')];buttons.forEach(b=>b.disabled=true);try{await fn();}catch(e){status(e.message||'操作失败',true);}finally{busy=false;buttons.forEach(b=>b.disabled=false);}}
function total(){$('st-total').textContent=cases.reduce((s,c)=>s+c.score,0);}
function element(tag,text){const t=document.createElement(tag);if(text!==undefined)t.textContent=text;return t;}
function renderCases(){
 const body=$('st-cases');body.replaceChildren();
 cases.forEach((c,index)=>{
  const tr=element('tr');tr.append(element('td',c.input),element('td',c.output));
  for(const key of ['score','group']){const td=element('td');const n=element('input');n.type='number';n.min=0;n.max=key==='score'?100:200;n.value=c[key];n.disabled=init.frozen;n.setAttribute('aria-label',c.input+(key==='score'?' 分数':' 分组'));n.oninput=()=>{c[key]=Number(n.value);mark();total();};td.append(n);tr.append(td);}
  const td=element('td'),b=element('button','移除');b.className='secondary';b.disabled=init.frozen;b.onclick=()=>{cases.splice(index,1);mark();renderCases();};td.append(b);tr.append(td);body.append(tr);
 });total();
}
async function fileList(){
 const list=await api('files');files=list.files;const table=element('table');table.className='studio-table';const h=element('tr');['文件','大小','操作'].forEach(x=>h.append(element('th',x)));table.append(h);
 files.forEach(f=>{const tr=element('tr'),td=element('td'),b=element('button','查看 / 编辑');b.className='secondary';b.disabled=f.size>1024*1024;b.onclick=()=>run(async()=>{const r=await api('file/'+encodeURIComponent(f.name));editedFile=f.name;$('st-filename').textContent=f.name;$('st-file-body').value=r.text;$('st-file-editor').hidden=false;});td.append(b);tr.append(element('td',f.name),element('td',(f.size/1024).toFixed(1)+' KiB'),td);table.append(tr);});$('st-files').replaceChildren(table);
}
function payload(){return {title:$('st-title').value,level:$('st-level').value,time:Number($('st-time').value),memory:Number($('st-memory').value),statement:$('st-statement').value,standard:$('st-standard').value,cases};}
async function save(force=false){if(init.frozen||(!dirty&&!force))return;const data=await api('save',{rev,data:payload()});setRev(data.rev);dirty=false;$('st-dirty').textContent='已保存';status('草稿已保存。');}
async function checkStatus(){const s=await api('status');$('st-hydro').textContent=({none:'尚未同步',importing:'正在导入，请稍后查询',ready:'Hydro 导入完成，可以提交标程',failed:'导入失败：'+(s.error||'请检查评测服务器日志')})[s.state]||s.state;return s;}
async function preview(){const response=await fetch('/api/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:$('st-statement').value})});if(!response.ok)throw Error(await response.text());$('st-preview').innerHTML=await response.text();}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-tab]').forEach(t=>t.setAttribute('aria-selected',String(t===b)));document.querySelectorAll('[data-pane]').forEach(p=>p.hidden=p.dataset.pane!==b.dataset.tab);if(b.dataset.tab==='1')run(fileList);});
for(const id of ['st-title','st-level','st-time','st-memory','st-statement','st-standard'])$(id).addEventListener('input',mark);
$('st-preview-btn').onclick=()=>run(preview);
$('st-sample').onclick=()=>{const t=$('st-statement');t.setRangeText('\n## 样例输入\n\n\x60\x60\x60\n\n\x60\x60\x60\n\n## 样例输出\n\n\x60\x60\x60\n\n\x60\x60\x60\n',t.selectionStart,t.selectionEnd,'end');mark();t.focus();};
$('st-list').onclick=()=>run(fileList);
$('st-save').onclick=()=>run(()=>save(true));
$('st-upload-btn').onclick=()=>run(async()=>{
 await save();const selected=[...$('st-upload').files];if(!selected.length)throw Error('请选择文件');
 for(const f of selected){if(f.size>32*1024*1024)throw Error(f.name+' 超过 32 MiB');const name=/\.zip$/i.test(f.name)?'test.zip':f.name;
  const r=await api('upload/'+encodeURIComponent(name)+'?rev='+rev,f,true);setRev(r.rev);}
 $('st-upload').value='';await fileList();status('上传成功。请配置对应测试点及分数。');
});
$('st-close-file').onclick=()=>$('st-file-editor').hidden=true;
$('st-save-file').onclick=()=>run(async()=>{await save();const r=await api('file/'+encodeURIComponent(editedFile)+'?rev='+rev,new TextEncoder().encode($('st-file-body').value),true);setRev(r.rev);await fileList();status('文件已保存，需重新同步及试判。');});
$('st-autopair').onclick=()=>{const old=new Map(cases.map(c=>[c.input,c]));const names=new Set(files.map(f=>f.name));cases=files.filter(f=>/\.in$/i.test(f.name)).map(f=>{const stem=f.name.slice(0,-3),output=[stem+'.out',stem+'.ans'].find(n=>names.has(n));return output?{input:f.name,output,score:old.get(f.name)?.score||0,group:old.get(f.name)?.group||0}:null;}).filter(Boolean);renderCases();mark();};
$('st-equal').onclick=()=>{if(!cases.length)return;cases.forEach((c,i)=>c.score=Math.floor(100/cases.length)+(i<100%cases.length?1:0));renderCases();mark();};
$('st-prepare').onclick=()=>run(async()=>{await save();await api('prepare',{rev});await checkStatus();status('已发送同步请求。');});
$('st-status-btn').onclick=()=>run(checkStatus);
$('st-test').onclick=()=>run(async()=>{if(dirty)throw Error('请先保存并重新同步');const r=await api('test',{rev});$('st-hydro').textContent='标程已提交，正在评测';
 for(let i=0;i<60;i++){await new Promise(resolve=>setTimeout(resolve,1500));const result=await api('result?receipt='+encodeURIComponent(r.receipt));$('st-hydro').textContent=result.verdict+(result.score===null?'':' · '+result.score+' 分');const table=element('table');table.className='studio-table';(result.cases||[]).forEach(c=>{const tr=element('tr');[c.subtaskId+' / #'+c.id,c.verdict,c.score==null?'—':c.score+' 分',c.timeMs+' ms',c.memoryKiB+' KiB'].forEach(v=>tr.append(element('td',v)));table.append(tr);});$('st-result').replaceChildren(table);if(!result.pending){status(result.score===100&&result.status===1?'标程已通过，可以发布。':'标程未通过全部测试点，请修改后重新同步。',result.score!==100||result.status!==1);return;}}
 throw Error('评测仍在运行，请稍后重试试判。');
});
for(const action of ['attach','publish']){const b=$('st-'+action);if(b)b.onclick=()=>run(async()=>{if(dirty)throw Error('请先保存并重新同步试判');const r=await api(action,{rev});dirty=false;location.reload();});}
window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
renderCases();run(preview);
})();`;
function existingEditor(info){
  return style+`<section class="studio"><header class="studio-header"><div><h1>编辑已有赛题</h1><p>${esc(info.title)} · ${esc(info.task.id)}</p></div><a href="${home}?contest=${esc(info.contest)}">返回比赛管理</a></header>
  <section class="studio-panel"><p>此处只修改现有题号的标题与题面，不会覆盖已经使用的评测数据或改变历史成绩。</p>
  <label>题目名称<input id="existing-title" maxlength="120" value="${esc(info.task.title)}"></label>
  <div class="studio-panes"><label>题面（Markdown）<textarea id="existing-statement" rows="24" maxlength="50000" spellcheck="false">${esc(info.task.statementOverride||'')}</textarea></label><article id="existing-preview" class="studio-preview prose"></article></div>
  <div class="studio-toolbar"><button id="existing-save">保存题面</button><button id="existing-render" class="secondary">预览</button><span id="existing-status" role="status"></span></div></section></section>
  <script>(()=>{const cfg=${safeJson({contest:info.contest,task:info.task.id,updated:info.updated})};const $=id=>document.getElementById(id);
  async function preview(){const r=await fetch('/api/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:$('existing-statement').value})});if(r.ok)$('existing-preview').innerHTML=await r.text();else $('existing-status').textContent=await r.text();}
  $('existing-render').onclick=preview;preview();
  $('existing-save').onclick=async()=>{const b=$('existing-save');b.disabled=true;try{const r=await fetch('/api/studio/task-save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...cfg,title:$('existing-title').value,statement:$('existing-statement').value})});if(!r.ok)throw Error(await r.text());location.reload();}catch(e){$('existing-status').textContent=e.message;b.disabled=false;}};
  })();</script>`;
}
