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
const independent=stu(global,'create');
assert.equal(stu(global,'get',independent).contest,null);
assert.equal(stu(global,'list').canCreateBank,true);
assert.equal(stu(global,'get',independent).canRate,false);
const draft=stu(global,'get',independent);
stu(global,'save',{...independent,rev:draft.rev,data:{...draft.data,level:'NOI/NOI+'}});
assert.equal(stu(global,'get',independent).data.level,'未评定');
deny(()=>stu(global,'bank-rate',{id:'P1001',level:'NOI/NOI+'}),403);
deny(()=>stu(staff,'create'),403);
deny(()=>call(global,'role-list'),403);
deny(()=>call(global,'role-set',{target:regular,enabled:true}),403);
assert.equal(call(a('Manager',false,false,'new-account'),'role-status').enabled,false);
call(root,'role-set',{target:global,enabled:false});
assert.equal(call(global,'role-status').enabled,false);
assert.deepEqual(call(root,'role-list').ids,[]);
deny(()=>stu(global,'get',{id}),403);
deny(()=>stu(global,'get',independent),403);
deny(()=>stu(global,'create'),403);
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
for(const p of ['/contests','/contests/new','/contests/first/edit','/contest-management?contest=second','/contest-management']) {
 const response=await fetchAs(p,'Manager'); assert.equal(response.status,200,p); 
 if(p.endsWith('/edit')) {const h=await response.text();assert.doesNotMatch(h,/name="staff"/);assert.doesNotMatch(h,/name="organizer"/);}
}
const managerBank=await (await fetchAs('/problems','Manager')).text();
assert.match(managerBank,/创建题库题目/);
assert.match(managerBank,/nav-popover/);
assert.doesNotMatch(await (await fetchAs('/problems','Regular')).text(),/创建题库题目/);
assert.match(await (await fetchAs('/problems/P1001','Root')).text(),/评定难度/);
assert.equal((await fetchAs('/api/studio/bank-rate','Manager',{id:'P1001',level:'普及-'})).status,403);
assert.equal((await fetchAs('/api/studio/bank-rate','Root',{id:'P1001',level:'普及-'})).status,200);
assert.match(await (await fetchAs('/problems/P1001','Regular')).text(),/普及-/);
assert.equal((await fetchAs('/admin/users','Manager')).status,403);
assert.equal((await fetchAs('/admin/stats','Manager')).status,403);
assert.equal((await fetchAs('/api/admin/users/Regular/contest-role','Manager',{enabled:true})).status,403);
// Real form POSTs traverse the Worker role lookup, contest page and durable
// store; GET-only tests previously missed the global manager save regression.
const formAs=(path,username,body)=>worker.fetch(new Request('https://test'+path,{
 method:'POST',headers:{...(username?{Cookie:'session='+tokens.get(username)}:{}),
 'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body)
}),env);
const local=t=>new Date(t+8*3600000).toISOString().slice(0,16);
const form={slug:'http-manager',title:'HTTP manager draft',description:'test',
 starts:local(now+3600000),ends:local(now+7200000),organizer:'Regular',staff:'Regular'};
for(const name of ['Regular','Admin'])assert.equal((await formAs('/contests/new',name,form)).status,403);
assert.equal((await formAs('/contests/new',null,form)).status,401);
const created=await formAs('/contests/new','Manager',form);
assert.equal(created.status,302,await created.clone().text());
assert.match(created.headers.get('location'),/\/contests\/http-manager$/);
const draftContest=call(root,'get',{slug:'http-manager',full:true});
assert.equal(draftContest.organizer,root.id);
assert.deepEqual(draftContest.staff,[]);
const edited={...form,title:'Saved and published',expectedUpdated:String(draftContest.updated),
 published:'1',task_id:'P1001',task_pid:'',task_title:'',task_statement:''};
const saved=await formAs('/contests/http-manager/edit','Manager',edited);
assert.equal(saved.status,302,await saved.clone().text());
const published=call(root,'get',{slug:'http-manager',full:true});
assert.equal(published.title,'Saved and published');
assert.equal(published.tasks[0].id,'P1001');
assert.equal(published.published,1);
assert.equal((await formAs('/contests/http-manager/edit','Manager',edited)).status,409);
assert.equal((await formAs('/contests/http-manager/edit','Regular',edited)).status,403);
assert.equal((await formAs('/contests/http-manager/edit','Admin',edited)).status,403);
assert.equal((await fetchAs('/contests/http-manager/problems/P1001','Regular')).status,403);
assert.equal((await formAs('/contests/new','Manager',{...form,slug:'new'})).status,400);
// A large main-bank import should use one catalog lookup, not 52 lookups.
for(let i=2;i<=52;i++){
 const problem={id:'P'+(1000+i),title:'Bank '+i,hydroPid:'TEST'+i,statement:'题面',level:'未评定'};
 db.prepare('INSERT INTO studio_bank(draft,problem,title,level) VALUES(?,?,?,?)').run('import-test-'+i,JSON.stringify(problem),problem.title,problem.level);
}
let bankQueries=0;
const oldFetch=store.fetch.bind(store);
store.fetch=async request=>{
 if(request.url.includes('bank-list')||request.url.includes('bank-get'))bankQueries++;
 return oldFetch(request);
};
const large=new URLSearchParams({...form,slug:'large-bank',published:'1'});
for(let i=1;i<=52;i++)for(const [key,value] of Object.entries({task_id:'P'+(1000+i),task_pid:'',task_title:'',task_statement:''}))large.append(key,value);
const largeResponse=await formAs('/contests/new','Manager',large);
assert.equal(largeResponse.status,302,await largeResponse.clone().text());
assert.equal(call(root,'get',{slug:'large-bank',full:true}).tasks.length,52);
assert.equal(bankQueries,1);
// A valid large Chinese statement bundle can exceed 3 MB after URL encoding.
const big=new URLSearchParams({...form,slug:'large-chinese',published:'1'});
for(let i=0;i<13;i++)for(const [key,value] of Object.entries({task_id:String.fromCharCode(65+i),task_pid:'CHINESE'+i,task_title:'长题面'+i,task_statement:'题'.repeat(30000)}))big.append(key,value);
assert.ok(new TextEncoder().encode(big.toString()).length>3000000);
const bigResponse=await formAs('/contests/new','Manager',big);
assert.equal(bigResponse.status,302,await bigResponse.clone().text());
// Renumbering and removing a linked task must preserve data and release the
// correct draft lock, with no changes to the judge test data/version.
const attached=stu(global,'create',{contest:'second'});
const original=stu(global,'get',attached);
const preparedData={...original.data,title:'Draft task',statement:'题目内容',time:2000,memory:384,
 standard:'#include<bits/stdc++.h>\nint main(){}',cases:[{input:'1.in',output:'1.out',score:100,group:1}]};
stu(global,'save',{...attached,rev:original.rev,data:preparedData});
const {prepared}=stu(global,'prepare',{...attached,rev:2,hash:'a'.repeat(64)});
stu(global,'tested',{...attached,rev:2,pid:prepared.pid,status:1,score:100});
assert.deepEqual(stu(global,'attach',{...attached,rev:2}),{task:'A'});
const current=call(root,'get',{slug:'second',full:true});
const changed={...form,title:'Renumbered',expectedUpdated:String(current.updated),task_id:'B',task_pid:prepared.pid,task_title:'Renamed',task_statement:'新的题面'};
const renumbered=await formAs('/contests/second/edit','Manager',changed);
assert.equal(renumbered.status,302,await renumbered.clone().text());
const task=call(root,'get',{slug:'second',full:true}).tasks[0];
assert.equal(task.time,2000);assert.equal(task.memory,384);assert.equal(task.studioDraft,attached.id);
assert.equal(stu(global,'get',attached).attached,'B');
const removed=await formAs('/contests/second/edit','Manager',{...form,title:'Removed',expectedUpdated:String(call(root,'get',{slug:'second'}).updated)});
assert.equal(removed.status,302,await removed.clone().text());
assert.equal(stu(global,'get',attached).attached,null);
assert.equal((await fetchAs(endpoint,'Root',{enabled:false})).status,200);
assert.equal((await formAs('/contests/new','Manager',{...form,slug:'after-revoke'})).status,403);
assert.equal((await formAs('/contests/http-manager/edit','Manager',{...edited,expectedUpdated:String(published.updated)})).status,403);
assert.equal((await fetchAs('/contests/new','Manager')).status,403);
assert.equal((await fetchAs('/contest-management?contest=second','Manager')).status,403);
console.log('PASS: role grant/revoke, account incarnation, all contests, protected staff and organizer, HTTP root-only role settings and isolation.');
