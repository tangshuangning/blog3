import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {contestSchema,storedContest} from '../src/contests.js';
import {studioSchema,storedStudio} from '../src/problem-studio.js';
import {CommunityStore,identity} from '../src/community.js';
const db=new DatabaseSync(':memory:');
const sql={exec(q,...params){const st=db.prepare(q);const rows=st.columns().length?st.all(...params):(st.run(...params),[]);return {toArray:()=>rows}}};
const ctx={storage:{sql,transactionSync(fn){db.exec('BEGIN');try{const x=fn();db.exec('COMMIT');return x}catch(e){db.exec('ROLLBACK');throw e}}}};
const store=new CommunityStore(ctx,{});
store.initializeRecords();
const a=(name,root=false,admin=false,createdAt='2026')=>({id:JSON.stringify([name,createdAt]),name,root,admin});
const root=a('Root',true,true), global=a('Manager'), regular=a('Regular'), admin=a('Admin',false,true), staff=a('Staff');
const forged={...regular,contestAdmin:true};
const call=(actor,action,extra={})=>storedContest(store,action,{actor,...extra});
const stu=(actor,action,extra={})=>storedStudio(store,action,{actor,...extra});
const deny=(fn,status)=>assert.throws(fn,e=>e.status===status);
const now=Date.now();
const contest=(slug,organizer=root)=>({slug,title:slug,description:'initial',tasks:[],organizer,staff:[staff],starts:now+500000,ends:now+600000,published:false});
for(const slug of ['first','second'])call(root,'edit',{data:contest(slug),edit:false});
assert.equal(call(global,'list').rows.length,0);
deny(()=>call(global,'edit',{data:contest('first'),edit:true}),403);
deny(()=>call(admin,'role-set',{target:admin,enabled:true}),403);
deny(()=>call(forged,'role-set',{target:forged,enabled:true}),403);
deny(()=>call(forged,'get',{slug:'first'}),404);
deny(()=>stu(forged,'create',{contest:'second'}),403);
call(root,'role-set',{target:global,enabled:true});
assert.deepEqual(call(root,'role-list').ids,[global.id]);
assert.equal(call(global,'role-status').enabled,true);
assert.equal(call(global,'list').rows.length,2);
assert.equal(stu(global,'list').contests.length,2);
const before=call(root,'get',{slug:'first',full:true});
call(global,'edit',{data:{...contest('first',regular),title:'updated',staff:[regular]},edit:true});
const after=call(root,'get',{slug:'first',full:true});
assert.equal(after.organizer,root.id);
assert.deepEqual(after.staff,before.staff);
assert.equal(after.title,'updated');
call(global,'edit',{data:contest('third',regular),edit:false});
assert.equal(call(root,'get',{slug:'third'}).organizer,root.id);
assert.equal(call(root,'get',{slug:'third',full:true}).staff.length,0);
const {id}=stu(global,'create',{contest:'second'});
assert.equal(stu(global,'get',{id}).contest,'second');
deny(()=>stu(global,'create'),403);
deny(()=>call(global,'role-list'),403);
deny(()=>call(global,'role-set',{target:regular,enabled:true}),403);
assert.equal(call(a('Manager',false,false,'new-account'),'role-status').enabled,false);
call(root,'role-set',{target:global,enabled:false});
assert.equal(call(global,'role-status').enabled,false);
assert.deepEqual(call(root,'role-list').ids,[]);
deny(()=>stu(global,'get',{id}),403);
deny(()=>call(global,'edit',{data:contest('second'),edit:true}),403);
deny(()=>call({...global,contestAdmin:true},'get',{slug:'second'}),404);
assert.equal(call(global,'list').rows.length,0); // no implicit residual organizer access
assert.equal(call(staff,'get',{slug:'first'}).management,true);
assert.equal(call(admin,'role-status').enabled,false);
// Full HTTP authorization with in-memory Worker and Durable Object
const {default:worker}=await import('../src/index.js');
const targetUser={username:'Manager',createdAt:'2026',role:'user'};
const rootUser={username:'Root',createdAt:'2026',role:'admin'};
const regularUser={username:'Regular',createdAt:'2026',role:'user'};
const adminUser={username:'Admin',createdAt:'2026',role:'admin'};
const tokens=new Map([rootUser,targetUser,regularUser,adminUser].map(u=>[u.username,crypto.randomUUID()]));
const kv=new Map([['users-index',['Root','Manager','Regular','Admin']],... [targetUser,rootUser,regularUser,adminUser].flatMap(u=>[['user:'+u.username,u],['session:'+tokens.get(u.username),{username:u.username,key:u.username,userCreated:u.createdAt}]])]);
const env={ADMIN_USERNAMES:'Root',POSTS:{get:async(key)=>Array.isArray(key)?new Map(key.map(k=>[k,kv.get(k)||null])):kv.get(key)||null},COMMUNITY_STORE:{idFromName:x=>x,get:()=>({fetch:async(url,init)=>store.fetch(new Request(url,init))})}};
const fetchAs=(path,username,body)=>worker.fetch(new Request('https://test'+path,{method:body?'POST':'GET',headers:{...(username?{Cookie:'session='+tokens.get(username)}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
const endpoint='/api/admin/users/Manager/contest-role';
assert.equal((await fetchAs(endpoint,null,{enabled:true})).status,401);
assert.equal((await fetchAs(endpoint,'Admin',{enabled:true})).status,403);
assert.equal((await fetchAs(endpoint,'Regular',{enabled:true})).status,403);
assert.equal((await fetchAs(endpoint,'Root',{enabled:true})).status,200);
const panel=await fetchAs('/admin/users','Root');
assert.equal(panel.status,200); assert.match(await panel.text(),/收回全站比赛管理/);
for(const p of ['/contests','/contests/new','/contests/first/edit','/contest-management?contest=second']) {
 const response=await fetchAs(p,'Manager'); assert.equal(response.status,200,p); 
 if(p.endsWith('/edit')) {const h=await response.text();assert.doesNotMatch(h,/name="staff"/);assert.doesNotMatch(h,/name="organizer"/);}
}
assert.equal((await fetchAs('/admin/users','Manager')).status,403);
assert.equal((await fetchAs('/admin/stats','Manager')).status,403);
assert.equal((await fetchAs('/api/admin/users/Regular/contest-role','Manager',{enabled:true})).status,403);
assert.equal((await fetchAs(endpoint,'Root',{enabled:false})).status,200);
assert.equal((await fetchAs('/contests/new','Manager')).status,403);
assert.equal((await fetchAs('/contest-management?contest=second','Manager')).status,403);
console.log('PASS: role grant/revoke, account incarnation, all contests, protected staff and organizer, HTTP root-only role settings and isolation.');

// Public, not-yet-started contests: no tasks, metadata, code, or editor
// access until the clock reaches the start, regardless of normal admin role.
const outsider=a('Outsider');
const privateTask={id:'A',title:'PRIVATE_CONTEST_TASK_73',hydroPid:'PRIVATEPID73',statementOverride:'PRIVATE_STATEMENT_73'};
const upcoming={...contest('upcoming'),published:true,staff:[staff],tasks:[privateTask]};
call(root,'edit',{data:upcoming,edit:false});
call(root,'edit',{data:{...contest('other'),staff:[outsider]},edit:false});
const {id:upcomingDraft}=stu(root,'create',{contest:'upcoming'});
for(const actor of [null,regular,admin,global,outsider,forged]) {
 const args={slug:'upcoming',problem:'A',full:true};
 const view=call(actor,'get',args);
 assert.deepEqual(view.tasks,[]);
 assert.equal(view.management,false);
 assert.equal(view.canReadTasks,false);
 assert.equal(view.canTrial,false);
 assert.doesNotMatch(JSON.stringify(view),/PRIVATE_(?:CONTEST_TASK|STATEMENT)|PRIVATEPID/);
 for(const action of ['task','rank','gate','history','audit','record']) {
   deny(()=>call(actor,action,args),403);
   deny(()=>call(actor,action,{...args,trial:true}),403);
 }
 if(actor) {
   deny(()=>call(actor,'edit',{data:upcoming,edit:true}),403);
   deny(()=>stu(actor,'task-get',{contest:'upcoming',task:'A'}),403);
   deny(()=>stu(actor,'task-save',{contest:'upcoming',task:'A',title:'bad'}),403);
   deny(()=>stu(actor,'get',{id:upcomingDraft}),403);
 }
}
call(root,'role-set',{target:global,enabled:true});
for(const actor of [root,global,staff]) {
 const view=call(actor,'get',{slug:'upcoming',full:true});
 assert.equal(view.canReadTasks,true);
 assert.equal(view.canTrial,true);
 assert.deepEqual(view.tasks,[privateTask]);
 assert.equal(call(actor,'gate',{slug:'upcoming',problem:'A',trial:true}).task.hydroPid,privateTask.hydroPid);
 assert.equal(stu(actor,'task-get',{contest:'upcoming',task:'A'}).task.title,privateTask.title);
}
call(root,'role-set',{target:global,enabled:false});
for(const username of [null,'Regular','Admin','Manager']) {
 const res=await fetchAs('/contests/upcoming',username);
 assert.equal(res.status,200);
 const content=await res.text();
 assert.doesNotMatch(content,/PRIVATE_(?:CONTEST_TASK|STATEMENT)|PRIVATEPID|href="\/contests\/upcoming\/(?:problems|rank|edit)"/);
 assert.match(content,/赛题和排行榜将在比赛开始后开放/);
 for(const p of ['/contests/upcoming/problems','/contests/upcoming/problems/A','/contests/upcoming/rank','/contests/upcoming/audit?problem=A']) {
   const denied=await fetchAs(p,username);
   assert.equal(denied.status,403,p);
   assert.doesNotMatch(await denied.text(),/PRIVATE_(?:CONTEST_TASK|STATEMENT)|PRIVATEPID/);
 }
 if(username){
   for(const p of ['/contests/upcoming/edit','/contest-management?contest=upcoming','/contest-management/contests/upcoming/tasks/A','/contest-management/'+upcomingDraft]) {
     assert.equal((await fetchAs(p,username)).status,403,p);
   }
   for(const lane of ['submissions','trial-submissions']) {
     const api='/api/contests/upcoming/problems/A/'+lane;
     assert.equal((await fetchAs(api,username)).status,403);
     assert.equal((await fetchAs(api,username,{code:'int main(){}',language:'17'})).status,403);
     assert.equal((await fetchAs(api+'/fake-receipt',username)).status,403);
   }
 }
}
for(const p of ['/contests/upcoming/problems','/contests/upcoming/problems/A','/contests/upcoming/edit','/contest-management/contests/upcoming/tasks/A']) {
 const res=await fetchAs(p,'Root');
 assert.equal(res.status,200,p);
 assert.match(await res.text(),/PRIVATE_CONTEST_TASK_73/);
}
// Simulate reaching the scheduled start without changing any production data.
store.sql.exec('UPDATE contests SET starts=? WHERE slug=?',Date.now()-1000,'upcoming');
for(const actor of [null,regular,admin,global,outsider]) {
 assert.equal(call(actor,'get',{slug:'upcoming',full:true}).canReadTasks,true);
 assert.equal(call(actor,'get',{slug:'upcoming',full:true}).tasks[0].title,privateTask.title);
 if(actor)deny(()=>call(actor,'edit',{data:upcoming,edit:true}),403);
}
assert.equal(call(root,'get',{slug:'upcoming'}).canTrial,false);
assert.equal((await fetchAs('/contests/upcoming/problems/A','Regular')).status,200);
console.log('PASS: published upcoming contest secrecy & pre-start access controls, direct URL/API denial, authorized trial access, automatic opening at start.');
