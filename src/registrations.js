// Registration is an explicit owner-reviewed workflow. The singleton Durable
// Object serializes account creation and never returns password material.
export const REGISTRATION_REVIEWER = 'Chegada_';
export const registrationOwner = user => user?.username === REGISTRATION_REVIEWER && user.isRootAdmin === true;
const reviewerActor = actor => actor?.name === REGISTRATION_REVIEWER && actor.root === true;
const ID = /^[0-9a-f]{32}$/;
const NAME = /^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/;
const HEX = /^[0-9a-f]+$/;
const schema = [
  `CREATE TABLE IF NOT EXISTS registration_requests (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, reason TEXT NOT NULL,
    salt TEXT, password_hash TEXT, status TEXT NOT NULL DEFAULT 'pending',
    created INTEGER NOT NULL, decided INTEGER
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS registration_pending_name ON registration_requests(username) WHERE status='pending'",
  'CREATE INDEX IF NOT EXISTS registration_requests_status ON registration_requests(status,created,id)',
];
const labels = {pending:'待审核',approved:'已通过',rejected:'已拒绝'};
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const time = value => new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'}).format(value);

class RegistrationError extends Error {
  constructor(message,status=400){super(message);this.status=status;}
}
function fail(message,status=400){throw new RegistrationError(message,status);}
function reserved(env,username){
  const protectedNames=[REGISTRATION_REVIEWER,...String(env.ADMIN_USERNAMES||'').split(',').map(s=>s.trim()).filter(Boolean)];
  return protectedNames.some(n=>n.toLowerCase()===username.toLowerCase());
}
function validateApplication(env,args) {
  if(typeof args.username!=='string'||!NAME.test(args.username)||reserved(env,args.username))
    fail('用户名无效或不可申请。');
  if(typeof args.reason!=='string'||!args.reason.trim()||args.reason.length>500)
    fail('请填写 1～500 字的申请理由。');
  if(typeof args.salt!=='string'||args.salt.length!==32||!HEX.test(args.salt)||
     typeof args.passwordHash!=='string'||args.passwordHash.length!==64||!HEX.test(args.passwordHash))
    fail('密码信息无效。');
}

async function stored(store,action,args,tools) {
  if(!store.registrationInitialized){
    store.ctx.storage.transactionSync(()=>{for(const sql of schema)store.sql.exec(sql);});
    store.registrationInitialized=true;
  }
  const {env}=store;
  if(action==='apply'){
    validateApplication(env,args);
    // A pending application does not create an account or a session.
    if(await tools.getUser(env,args.username) ||
       store.row("SELECT 1 FROM registration_requests WHERE username=? AND status='pending'",args.username))
      fail('此用户名已被使用或已有待审核申请。',409);
    if(store.row("SELECT count(*) n FROM registration_requests WHERE status='pending'").n>=500)
      fail('待审核申请已达上限，请稍后再申请。',429);
    const id=crypto.randomUUID().replaceAll('-','');
    store.sql.exec('INSERT INTO registration_requests(id,username,reason,salt,password_hash,created) VALUES(?,?,?,?,?,?)',
      id,args.username,args.reason.trim(),args.salt,args.passwordHash,Date.now());
    return {id,status:'pending'};
  }
  if(action==='status'){
    if(typeof args.id!=='string'||!ID.test(args.id))fail('申请编号无效。');
    const row=store.row('SELECT username,status FROM registration_requests WHERE id=?',args.id);
    if(!row)fail('未找到申请，请确认申请编号。',404);
    return row;
  }
  if(!reviewerActor(args.actor))fail('仅站主 Chegada_ 可以审核注册申请。',args.actor?403:401);
  if(action==='list'){
    const status=Object.hasOwn(labels,args.status)?args.status:'pending';
    const page=Math.min(10000,Math.max(1,Number.parseInt(args.page,10)||1));
    const rows=store.rows('SELECT id,username,reason,status,created,decided FROM registration_requests WHERE status=? ORDER BY created DESC,id DESC LIMIT 31 OFFSET ?',status,(page-1)*30);
    return {rows:rows.slice(0,30),more:rows.length>30,page,status,pending:store.row("SELECT count(*) n FROM registration_requests WHERE status='pending'").n};
  }
  if(!['approve','reject'].includes(action)||typeof args.id!=='string'||!ID.test(args.id))fail('操作不存在。',404);
  const row=store.row('SELECT * FROM registration_requests WHERE id=?',args.id);
  if(!row)fail('申请不存在。',404);
  const desired=action==='approve'?'approved':'rejected';
  if(row.status!=='pending'){
    if(row.status===desired)return {status:row.status};
    fail('该申请已经处理。',409);
  }
  const existing=await tools.getUser(env,row.username);
  // Recovery across an interrupted account write: a successful approval is
  // identified by its registration ID, not merely by the chosen username.
  const alreadyCreated=existing?.registrationRequestId===row.id;
  if(action==='reject'&&alreadyCreated)fail('该账号已在此前的审核中创建，请重新点击通过以确认。',409);
  if(action==='approve'){
    if(reserved(env,row.username))fail('该用户名不可注册。',409);
    if(existing&&!alreadyCreated)fail('用户名已被占用，请拒绝此申请。',409);
    if(!alreadyCreated){
      const record={username:row.username,salt:row.salt,passwordHash:row.password_hash,
        role:'user',createdAt:new Date(row.created).toISOString(),registrationRequestId:row.id};
      if(!await tools.saveUser(env,record,row.username,true))
        fail('用户名已被占用，请拒绝此申请。',409);
    }else if(!env.BLOG_DB){
      await tools.addToUsersIndex(env,row.username);
    }
  }
  // Remove redundant password material from the queue on either decision.
  store.sql.exec("UPDATE registration_requests SET status=?,decided=?,salt=NULL,password_hash=NULL WHERE id=? AND status='pending'",
    desired,Date.now(),row.id);
  return {status:desired};
}

export async function registrationStoreRequest(store,request,tools){
  // Use the same singleton queue for all writes (including the KV account
  // index); an async storage operation must not allow another decision through.
  const run=async()=>{
    try{
      const action=new URL(request.url).pathname.split('/')[2];
      return Response.json(await stored(store,action,await request.json(),tools));
    }catch(error){
      if(!(error instanceof RegistrationError))throw error;
      return Response.json({error:error.message},{status:error.status});
    }
  };
  const previous=store.registrationChain||Promise.resolve();
  const current=previous.then(run,run);
  store.registrationChain=current.catch(()=>{});
  return current;
}

async function callStore(env,action,args){
  if(!env.COMMUNITY_STORE)fail('注册申请服务暂不可用。',503);
  const id=env.COMMUNITY_STORE.idFromName('registration-requests-v1');
  const res=await env.COMMUNITY_STORE.get(id).fetch('https://community.internal/registrations/'+action,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args),
  });
  const result=await res.json();
  if(!res.ok)fail(result.error||'申请服务暂不可用。',res.status);
  return result;
}

function applicationPage(tools){
  return tools.layout({title:'申请注册',active:'login',body:`
    <section class="login-section">
      <h1 class="login-title">申请注册</h1>
      <p class="login-sub">网站已关闭开放注册。申请将发送给 Chegada_，通过后才能登录。</p>
      <form id="request-form" class="login-form">
        <label>用户名<input name="username" type="text" required minlength="2" maxlength="20" autocomplete="username" /></label>
        <label>设置密码<input name="password" type="password" required minlength="6" maxlength="256" autocomplete="new-password" /></label>
        <label>申请理由<textarea name="reason" required maxlength="500" rows="4" placeholder="简单介绍自己和希望加入的原因" style="width:100%;font:inherit;padding:10px;resize:vertical"></textarea></label>
        <button class="btn btn-save" type="submit">向 Chegada_ 提交申请</button>
        <p class="form-error" id="request-error" role="alert" hidden></p>
        <p id="request-result" role="status" hidden></p>
      </form>
      <p class="login-hint"><a href="/login">返回登录</a></p>
    </section>
    <section class="login-section">
      <h2>查询审核状态</h2>
      <form class="login-form" id="status-form">
        <label>申请编号<input name="id" required minlength="32" maxlength="32" autocomplete="off" spellcheck="false" placeholder="提交申请后获得的编号" /></label>
        <button type="submit" class="btn">查询状态</button>
        <p id="status-error" class="form-error" role="alert" hidden></p>
        <p id="status-result" role="status" hidden></p>
      </form>
    </section>
    <script>
      const rf=document.getElementById('request-form'),sf=document.getElementById('status-form');
      async function postRegistration(url,payload){
        const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        if(!res.ok)throw Error(await res.text()||'操作失败');
        return res.json();
      }
      rf.addEventListener('submit',e=>{
        e.preventDefault();
        const data=Object.fromEntries(new FormData(rf));
        submitAction(rf.querySelector('button'),document.getElementById('request-error'),async()=>{
          const r=await postRegistration('/api/auth/registration-request',data);
          rf.reset();sf.elements.id.value=r.id;
          const el=document.getElementById('request-result');
          el.textContent='申请已提交，等待 Chegada_ 审核。请保存申请编号：'+r.id;
          el.hidden=false; el.style.overflowWrap='anywhere';
        });
      });
      sf.addEventListener('submit',e=>{
        e.preventDefault();
        submitAction(sf.querySelector('button'),document.getElementById('status-error'),async()=>{
          const r=await postRegistration('/api/auth/registration-status',{id:sf.elements.id.value.trim()});
          const el=document.getElementById('status-result');
          el.textContent=r.username+'：'+({pending:'待审核',approved:'审核通过，可使用原密码登录',rejected:'未通过，可重新提交申请'}[r.status]);
          el.hidden=false;
        });
      });
    </script>`});
}

function reviewPage(tools,user,data){
  const base='/admin/registration-requests';
  const qs=status=>base+'?status='+status;
  const tabs=Object.entries(labels).map(([key,label])=>`<a href="${qs(key)}" ${key===data.status?'aria-current="page"':''}>${label}${key==='pending'?' ('+data.pending+')':''}</a>`).join('');
  const content=data.rows.map(row=>`<article class="community-topic" id="request-${row.id}">
    <div style="min-width:0;flex:1"><h3>${esc(row.username)}</h3>
    <p class="community-byline">${time(row.created)} · ${labels[row.status]}${row.decided?' · '+time(row.decided):''}</p>
    <p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(row.reason)}</p></div>
    ${row.status==='pending'? `<div class="community-actions" data-request-id="${row.id}">
      <button type="button" class="btn btn-save" data-decision="approve">同意</button>
      <button type="button" class="btn btn-delete" data-decision="reject">拒绝</button></div>`:''}
  </article>`).join('');
  return tools.layout({title:'注册审核',user,active:'admin-registrations',community:true,wide:true,body:`
    <header class="community-heading"><h1>注册审核</h1><a href="/admin/users">账号管理</a></header>
    <nav class="community-tabs" aria-label="审核状态">${tabs}</nav>
    <section class="community-card community-topic-list">${content||'<p>暂无此类申请。</p>'}</section>
    <p class="form-error" role="alert" id="review-error" hidden></p>
    <nav class="community-pages">${data.page>1?`<a href="${qs(data.status)}&amp;page=${data.page-1}">上一页</a>`:''}
      <span>第 ${data.page} 页</span>${data.more?`<a href="${qs(data.status)}&amp;page=${data.page+1}">下一页</a>`:''}</nav>
    <script>
      document.querySelectorAll('button[data-decision]').forEach(button=>{
        button.onclick=()=>{
          const group=button.closest('[data-request-id]'),decision=button.dataset.decision;
          if(!confirm(decision==='approve'?'同意此注册申请并创建普通用户账号？':'拒绝此注册申请？'))return;
          const buttons=[...group.querySelectorAll('button')];
          buttons.forEach(b=>{if(b!==button)b.disabled=true;});
          submitAction(button,document.getElementById('review-error'),async()=>{
            const response=await fetch('/api/admin/registration-requests/'+group.dataset.requestId+'/'+decision,{method:'POST'});
            if(!response.ok)throw Error(await response.text()||'审核失败');
            location.reload();
          }).finally(()=>buttons.forEach(b=>b.disabled=false));
        };
      });
    </script>`});
}

export async function registrationRoute(request,env,user,tools){
  const url=new URL(request.url),path=url.pathname.replace(/\/$/,'');
  const api='/api/auth/registration-request',statusApi='/api/auth/registration-status',review='/admin/registration-requests';
  const decision=/^\/api\/admin\/registration-requests\/([0-9a-f]{32})\/(approve|reject)$/.exec(path);
  if(![api,statusApi,review,'/registration-request','/register','/api/auth/register'].includes(path)&&!decision)return null;
  try{
    // Old cached login pages and custom clients must not create users directly.
    if(path==='/api/auth/register')return tools.text('开放注册已关闭，请向 Chegada_ 提交注册申请。',403);
    if(path==='/register')return tools.redirect('/registration-request');
    if(path==='/registration-request'&&request.method==='GET')return user?tools.redirect('/'):tools.html(applicationPage(tools));
    if(path===api&&request.method==='POST'){
      if(user)fail('你已经登录，无须再次申请。',409);
      await tools.enforceRate(request,env,'registration-request',3);
      const data=await tools.readJson(request,4096);
      const username=tools.stringField(data.username,20,'用户名'),password=tools.stringField(data.password,256,'密码',false);
      const reason=tools.stringField(data.reason,500,'申请理由');
      if(password.length<6)fail('密码至少 6 位。');
      if(!NAME.test(username)||reserved(env,username)||!reason)fail('请填写有效的用户名和申请理由。');
      // Do not accept applications unless the named root reviewer exists.
      const recipients=await tools.getPublicAuthors(env,[REGISTRATION_REVIEWER],false);
      if(!recipients.has(REGISTRATION_REVIEWER)||!tools.isAdminUsername(env,REGISTRATION_REVIEWER))
        fail('注册审核服务暂未配置，请稍后再试。',503);
      const salt=tools.randomSaltHex();
      const passwordHash=await tools.hashPassword(password,salt);
      const result=await callStore(env,'apply',{username,reason,salt,passwordHash});
      // The request is durable even if the bell notification cannot be saved.
      try{
        await tools.sendMentionNotices(env,{username},recipients,{
          kind:'registration',registrationId:result.id,title:'新的注册申请',
        });
      }catch(error){console.warn('Registration notification failed',error?.message);}
      return tools.json(result,201);
    }
    if(path===statusApi&&request.method==='POST'){
      await tools.enforceRate(request,env,'registration-status',10);
      const data=await tools.readJson(request,512);
      return tools.json(await callStore(env,'status',{id:data.id}));
    }
    if(path===review||decision){
      if(!registrationOwner(user)){
        if(!user&&path===review&&request.method==='GET')return tools.redirect('/login');
        fail('仅站主 Chegada_ 可以审核注册申请。',user?403:401);
      }
      const actor=tools.identity(user);
      if(path===review&&request.method==='GET'){
        const data=await callStore(env,'list',{actor,status:url.searchParams.get('status'),page:url.searchParams.get('page')});
        return tools.html(reviewPage(tools,user,data));
      }
      if(decision&&request.method==='POST'){
        await tools.enforceRate(request,env,'registration-review',30,user);
        return tools.json(await callStore(env,decision[2],{actor,id:decision[1]}));
      }
    }
    return tools.text('不支持此操作。',405);
  }catch(error){
    if(!(error instanceof RegistrationError))throw error;
    return tools.text(error.message,error.status);
  }
}
