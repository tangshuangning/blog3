import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker,{CommunityStore} from '../src/index.js';
import {validInboxNotice} from '../src/community.js';

const kv=new Map();
const accounts=['Chegada_','AnotherRoot','Admin','Regular'];
const roles=['admin','admin','admin','user'];
const sessions=new Map();
accounts.forEach((username,i)=>{
  const user={username,role:roles[i],createdAt:'2026-01-01T00:00:00.000Z'};
  kv.set('user:'+username,user);
  const token=crypto.randomUUID();
  sessions.set(username,token);
  kv.set('session:'+token,{username,key:username,userCreated:user.createdAt});
});
kv.set('users-index',accounts);
const stores=new Map();
const env={
 ADMIN_USERNAMES:'Chegada_,AnotherRoot',
 POSTS:{
   async get(key){return Array.isArray(key)?new Map(key.map(k=>[k,kv.get(k)??null])):kv.get(key)??null;},
   async put(key,value){kv.set(key,JSON.parse(value));},
   async list({prefix=''}){return {keys:[...kv.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};},
 },
 COMMUNITY_STORE:{
  idFromName:id=>id,
  get(id){
    if(!stores.has(id)){
      const db=new DatabaseSync(':memory:'),local=new Map();
      const sql={exec(q,...params){const st=db.prepare(q);const rows=st.columns().length?st.all(...params):(st.run(...params),[]);return {toArray:()=>rows};}};
      const ctx={storage:{sql,kv:{get:k=>local.get(k),put:(k,v)=>local.set(k,v)},transactionSync(fn){db.exec('BEGIN');try{const x=fn();db.exec('COMMIT');return x;}catch(e){db.exec('ROLLBACK');throw e;}}}};
      stores.set(id,{db,store:new CommunityStore(ctx,env)});
    }
    return {fetch:(url,init)=>stores.get(id).store.fetch(new Request(url,init))};
  }
 }
};
let ipCounter=0;
const fetchAs=(path,username,body,method=body===undefined?'GET':'POST',extra={})=>
 worker.fetch(new Request('https://test'+path,{method,headers:{'CF-Connecting-IP':'test-'+(++ipCounter),
  ...(username?{Cookie:'session='+sessions.get(username)}:{}),
  ...(body===undefined?{}:{'Content-Type':'application/json'}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
const apply='/api/auth/registration-request',status='/api/auth/registration-status',review='/admin/registration-requests';
const decision=(id,what)=>'/api/admin/registration-requests/'+id+'/'+what;
const creds={username:'NewUser',password:'local-test-password',reason:'练习 OI <script>alert(1)</script>',role:'admin',isRootAdmin:true};
const login=body=>fetchAs('/api/auth/login',null,body);
const ok=async(res,expected=200)=>{assert.equal(res.status,expected,await res.clone().text());return res;};

const loginPage=await(await ok(await fetchAs('/login',null))).text();
// Guest restriction covers UI, direct pages, deep links, methods and expired sessions.
const guestHome=await (await ok(await fetchAs('/',null))).text();
const memberHome=await (await ok(await fetchAs('/','Regular'))).text();
for(const href of ['/problems','/contests','/records','/problems/P1001']){
  assert.ok(!guestHome.includes('href="'+href+'"'),href);
  assert.ok(memberHome.includes('href="'+href+'"'),href);
}
for(const path of ['/problems','/problems/','/problems/P1001','/problems/P1001/records','/contests','/contests/','/contests/sample','/contests/sample/problems','/contests/sample/problems/A','/contests/sample/rank','/contests/sample/audit?problem=A','/records','/records/abcdef','/contest-management']){
  const result=await fetchAs(path,null);
  assert.equal(result.status,302,path);
  assert.equal(result.headers.get('Location'),'/login?next='+encodeURIComponent(path),path);
  assert.equal(result.headers.get('Cache-Control'),'private, no-store');
  assert.equal(await result.text(),'');
  assert.equal((await fetchAs(path,null,undefined,'HEAD')).status,302);
  assert.equal((await fetchAs(path,null,undefined,'GET',{Cookie:'session=expired'})).status,302);
}
for(const path of ['/api/problems/P1001/submissions','/api/contests/sample/problems/A/submissions','/api/studio/bank-rate','/api/records']){
  assert.equal((await fetchAs(path,null)).status,401,path);
  assert.equal((await fetchAs(path,null,{})).status,401,path);
}
assert.equal((await fetchAs('/contests/sample/join',null,{})).status,401);
for(const path of ['/problems','/problems/P1001','/contests','/records']){
  assert.equal((await fetchAs(path,'Regular')).status,200,path);
}
const returnPath='/contests/sample/rank?page=2';
assert.match(await (await ok(await fetchAs('/login?next='+encodeURIComponent(returnPath),null))).text(),/location.href="\/contests\/sample\/rank\?page=2"/);
assert.equal((await fetchAs('/login?next='+encodeURIComponent(returnPath),'Regular')).headers.get('Location'),returnPath);
for(const bad of ['//evil.example','/\\evil.example','https://evil.example','/contests/../evil','/api/contests']){
  assert.equal((await fetchAs('/login?next='+encodeURIComponent(bad),'Regular')).headers.get('Location'),'/');
}
assert.match(loginPage,/开放注册已关闭/);
assert.match(loginPage,/href="\/registration-request"/);
assert.doesNotMatch(loginPage,/setMode\('register'\)|\/api\/auth\/register/);
assert.match(await (await ok(await fetchAs('/registration-request',null))).text(),/向 Chegada_ 提交申请/);
assert.equal((await fetchAs('/api/auth/register',null,creds)).status,403);
assert.equal((await fetchAs('/api/auth/register/',null,creds)).status,403);
assert.equal(kv.has('user:NewUser'),false);
assert.equal((await fetchAs(apply,null,{...creds,username:'Chegada_'})).status,400);
assert.equal((await fetchAs(apply,null,{...creds,username:'anotherroot'})).status,400);
assert.equal((await fetchAs(apply,null,{...creds,password:'x'})).status,400);
assert.equal((await fetchAs(apply,null,{...creds,reason:''})).status,400);
assert.equal((await fetchAs(apply,null,creds,'POST',{Origin:'https://evil.example'})).status,403);
const [one,two]=await Promise.all([fetchAs(apply,null,creds),fetchAs(apply,null,creds)]);
assert.deepEqual([one.status,two.status].sort(),[201,409]);
const successful=one.status===201?one:two;
assert.equal(successful.headers.get('Set-Cookie'),null);
const pending=await successful.json();
assert.match(pending.id,/^[0-9a-f]{32}$/);
assert.equal(pending.status,'pending');
assert.equal(kv.has('user:NewUser'),false);
assert.equal((await login(creds)).status,403);
assert.deepEqual(await(await ok(await fetchAs(status,null,{id:pending.id}))).json(),{username:'NewUser',status:'pending'});

const db=stores.get('registration-requests-v1').db;
const stored=db.prepare('SELECT * FROM registration_requests WHERE id=?').get(pending.id);
assert.match(stored.salt,/^[0-9a-f]{32}$/);assert.match(stored.password_hash,/^[0-9a-f]{64}$/);
assert.ok(!JSON.stringify(stored).includes(creds.password));
for(const user of ['Admin','Regular','AnotherRoot']){
 assert.equal((await fetchAs(review,user)).status,403);
 assert.equal((await fetchAs(decision(pending.id,'approve'),user,undefined,'POST')).status,403);
 assert.equal((await fetchAs(decision(pending.id,'reject'),user,undefined,'POST')).status,403);
}
assert.equal((await fetchAs(decision(pending.id,'approve'),null,undefined,'POST')).status,401);
assert.equal((await fetchAs(decision(pending.id,'approve'),'Chegada_',undefined,'POST',{Origin:'https://evil.example'})).status,403);
const panel=await (await ok(await fetchAs(review,'Chegada_'))).text();
assert.match(panel,/NewUser/);assert.match(panel,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.doesNotMatch(panel,new RegExp(stored.password_hash));
assert.doesNotMatch(panel,new RegExp(stored.salt));
assert.doesNotMatch(panel,/local-test-password/);
assert.match(panel,/同意/);assert.match(panel,/拒绝/);
const notices=await (await ok(await fetchAs('/api/notifications/unread','Chegada_'))).json();
assert.equal(notices.unread,1);
const inbox=await (await ok(await fetchAs('/notifications','Chegada_'))).text();
assert.match(inbox,/NewUser<\/strong> 发送了注册申请/);
assert.match(inbox,/前往审核/);
assert.equal((await (await ok(await fetchAs('/api/notifications/unread','Admin'))).json()).unread,0);
assert.equal(validInboxNotice({kind:'registration',registrationId:'bad',title:'x',actor:'y',at:Date.now()}),false);

await ok(await fetchAs(decision(pending.id,'approve'),'Chegada_',undefined,'POST'));
await ok(await fetchAs(decision(pending.id,'approve'),'Chegada_',undefined,'POST'));
assert.equal((await fetchAs(decision(pending.id,'reject'),'Chegada_',undefined,'POST')).status,409);
const user=kv.get('user:NewUser');
assert.equal(user.role,'user');assert.ok(user.createdAt);assert.equal(user.passwordHash,stored.password_hash);
assert.equal(kv.get('users-index').filter(n=>n==='NewUser').length,1);
assert.equal(db.prepare('SELECT salt FROM registration_requests WHERE id=?').get(pending.id).salt,null);
assert.equal(db.prepare('SELECT password_hash FROM registration_requests WHERE id=?').get(pending.id).password_hash,null);
assert.match((await ok(await login(creds))).headers.get('Set-Cookie'),/session=/);
assert.equal((await login({...creds,password:'wrong'})).status,403);
assert.equal((await (await ok(await fetchAs(status,null,{id:pending.id}))).json()).status,'approved');

const rejected=await (await ok(await fetchAs(apply,null,{...creds,username:'RejectUser'}),201)).json();
await ok(await fetchAs(decision(rejected.id,'reject'),'Chegada_',undefined,'POST'));
assert.equal(kv.has('user:RejectUser'),false);
assert.equal((await login({...creds,username:'RejectUser'})).status,403);
assert.equal((await (await ok(await fetchAs(status,null,{id:rejected.id}))).json()).status,'rejected');
assert.equal((await fetchAs(decision(rejected.id,'approve'),'Chegada_',undefined,'POST')).status,409);
assert.equal((await fetchAs(apply,null,{...creds,username:'RejectUser'})).status,201);
assert.match(await (await ok(await fetchAs(review+'?status=approved','Chegada_'))).text(),/NewUser/);
assert.match(await (await ok(await fetchAs(review+'?status=rejected','Chegada_'))).text(),/RejectUser/);
console.log('PASS: old register closed, concurrent request deduplication, no unapproved login/account, owner-only decisions, notifications, no password disclosure, approve/reject/status/idempotency and CSRF.');
