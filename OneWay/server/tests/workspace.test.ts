import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import express from "express";
import { authMiddleware } from "../src/middleware/auth";
import { workspaceRouter, exportWorkspaceOwner, purgeWorkspaceOwner } from "../src/routes/workspace";

process.env.NODE_ENV = "test";
delete process.env.JWT_AUTH_REQUIRED;
delete process.env.ONEWAY_DEV_AUTH_TOKEN;

async function fixture(t: any) {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE "User" (id TEXT PRIMARY KEY, displayName TEXT, accountStatus TEXT DEFAULT 'active');
    CREATE TABLE "OneWayIdentity" (userId TEXT PRIMARY KEY REFERENCES "User"(id), onewayId TEXT UNIQUE);
    CREATE TABLE "WorkspaceItem" (id TEXT PRIMARY KEY, workspaceId TEXT, type TEXT, title TEXT, status TEXT, metadataJson TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT DEFAULT CURRENT_TIMESTAMP);`);
  const owner = randomUUID(), editor = randomUUID(), viewer = randomUUID(), outsider = randomUUID();
  for (const [id, name] of [[owner,"Owner"],[editor,"Editor"],[viewer,"Viewer"],[outsider,"Outsider"]]) {
    db.prepare('INSERT INTO "User" (id,displayName) VALUES (?,?)').run(id,name);
    db.prepare('INSERT INTO "OneWayIdentity" (userId,onewayId) VALUES (?,?)').run(id,"OW-"+name);
  }
  const prisma: any = {
    $queryRawUnsafe: async (sql: string, ...params: any[]) => db.prepare(sql).all(...params),
    $executeRawUnsafe: async (sql: string, ...params: any[]) => Number(db.prepare(sql).run(...params).changes),
  };
  const app = express(); app.use(express.json({limit:"512kb"})); app.use(authMiddleware); app.use("/workspace",workspaceRouter({prisma,authenticate:(_req,_res,next)=>next()}));
  const server = app.listen(0,"127.0.0.1"); await new Promise<void>(resolve=>server.once("listening",resolve));
  const address=server.address(); assert.ok(address&&typeof address!=="string");
  const base=`http://127.0.0.1:${address.port}/workspace`;
  t.after(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));db.close()});
  const request=async(user: string,path: string,method="GET",body?:unknown)=>{
    const response=await fetch(base+path,{method,headers:{"content-type":"application/json",...(user?{"x-dev-user-id":user}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,data:await response.json(),cache:response.headers.get("cache-control")};
  };
  const create=async(user=owner,extra: any={})=>request(user,"/items","POST",{id:randomUUID(),type:"task",title:"Fictional work",metadata:{details:"Private test"},...extra});
  const patch=(item:any,extra:any={})=>({expectedRevision:item.revision,title:item.title,status:item.status,metadata:item.metadata,...extra});
  return {db,prisma,owner,editor,viewer,outsider,request,create,patch};
}

test("private CRUD is persistent, revision checked, idempotent on creation and account bound",async t=>{
  const f=await fixture(t),id=randomUUID(),body={id,type:"note",title:"First note",metadata:{details:"Original"}};
  let r=await f.request(f.owner,"/items","POST",body);assert.equal(r.status,201);assert.equal(r.data.item.revision,1);
  assert.equal((await f.request(f.owner,"/items","POST",body)).status,200);
  assert.equal((await f.request(f.owner,"/items","POST",{...body,title:"Conflicting"})).status,409);
  r=await f.request(f.owner,"/items/"+id,"PATCH",f.patch(r.data.item,{title:"Edited",metadata:{details:"Saved edit"}}));
  assert.equal(r.status,200);assert.equal(r.data.item.revision,2);assert.equal(r.data.item.metadata.details,"Saved edit");
  assert.equal((await f.request(f.owner,"/items/"+id,"PATCH",{expectedRevision:1,title:"Stale",status:"open",metadata:{details:"Old"}})).status,409);
  assert.equal((await f.request(f.owner,"/items/"+id,"PATCH",f.patch(r.data.item,{accountId:f.viewer}))).status,403);
  const list=await f.request(f.owner,"/items");assert.equal(list.cache,"no-store");assert.equal(list.data.items.length,1);assert.equal(list.data.items[0].title,"Edited");
  assert.equal((await f.request(f.owner,"/items/"+id,"DELETE",{expectedRevision:1})).status,409);
  assert.equal((await f.request(f.owner,"/items/"+id,"DELETE",{expectedRevision:2})).status,200);
  assert.equal((await f.request(f.owner,"/items/"+id)).status,404);
});

test("foreign item IDs, raw prefixed namespaces and legacy shared rows never reveal private data",async t=>{
  const f=await fixture(t),r=await f.create(),item=r.data.item;
  f.db.prepare('INSERT INTO "WorkspaceItem" (id,workspaceId,type,title,status) VALUES (?,\'personal\',\'note\',\'Legacy unowned data\',\'open\')').run(randomUUID());
  for(const user of [f.viewer,f.owner+":child"]){
    assert.deepEqual((await f.request(user,"/items")).data.items,[]);
    assert.equal((await f.request(user,"/items/"+item.id)).status,404);
    assert.equal((await f.request(user,"/items/"+item.id,"PATCH",f.patch(item))).status,404);
    assert.equal((await f.request(user,"/items/"+item.id,"DELETE",{expectedRevision:1})).status,404);
  }
  assert.equal((await f.request(f.viewer,"/items?workspaceId="+encodeURIComponent(f.owner+":personal"))).status,400);
  assert.equal((await f.request("","/items")).status,401);
  assert.equal((await f.request(f.owner,"/items")).data.items.length,1);
  const nested=(await f.create(f.owner+":child",{title:"Nested owner"})).data.item;
  assert.equal((await f.request(f.owner,"/items/"+nested.id)).status,404,'An owner prefix cannot absorb a distinct colon-containing identity');
});

test("shared workspaces require explicit membership, owner controls access, viewer reads and editor writes",async t=>{
  const f=await fixture(t),space=randomUUID();
  assert.equal((await f.request(f.owner,"/spaces","POST",{id:space,title:"Team"})).status,201);
  assert.equal((await f.request(f.owner,"/spaces","POST",{id:space,title:"Team"})).status,200);
  assert.equal((await f.request(f.outsider,"/items?workspaceId="+space)).status,404);
  assert.equal((await f.create(f.outsider,{workspaceId:space})).status,404);
  for(const [oneWayId,role]of [["OW-Editor","editor"],["OW-Viewer","viewer"]])assert.equal((await f.request(f.owner,"/spaces/"+space+"/members","POST",{oneWayId,role})).status,200);
  assert.equal((await f.request(f.editor,"/spaces/"+space+"/members","POST",{oneWayId:"OW-Outsider",role:"editor"})).status,403);
  const created=await f.create(f.editor,{workspaceId:space});assert.equal(created.status,201);
  const item=created.data.item;
  assert.equal((await f.request(f.viewer,"/items?workspaceId="+space)).data.items.length,1);
  assert.equal((await f.create(f.viewer,{workspaceId:space})).status,403);
  assert.equal((await f.request(f.viewer,"/items/"+item.id,"PATCH",f.patch(item))).status,403);
  assert.equal((await f.request(f.viewer,"/items/"+item.id,"DELETE",{expectedRevision:1})).status,403);
  assert.equal((await f.request(f.editor,"/items/"+item.id,"PATCH",f.patch(item,{title:"Edited by teammate"}))).status,200);
  assert.equal((await f.request(f.owner,"/spaces/"+space+"/members/"+f.editor,"DELETE")).status,200);
  assert.equal((await f.request(f.editor,"/items/"+item.id)).status,404);
  assert.equal((await f.request(f.editor,"/items?workspaceId="+space)).status,404);
  assert.equal((await f.request(f.viewer,"/spaces")).data.spaces.length,2);
  f.db.prepare('UPDATE "User" SET accountStatus=\'deleted\' WHERE id=?').run(f.owner);
  assert.equal((await f.request(f.viewer,"/items?workspaceId="+space)).status,404);
  assert.equal((await f.request(f.viewer,"/spaces")).data.spaces.length,1);
});

test("calendar keeps timezone and all-day data, validates chronology and filters overlapping events",async t=>{
  const f=await fixture(t),event={startsAt:"2026-03-08T00:00:00-07:00",endsAt:"2026-03-09T00:00:00-07:00",timeZone:"America/Phoenix",allDay:true};
  const r=await f.create(f.owner,{type:"event",title:"All-day event",metadata:{event}});assert.equal(r.status,201);
  assert.deepEqual(r.data.item.metadata.event,event);
  const q=new URLSearchParams({type:"event",from:"2026-03-08T07:00:00Z",to:"2026-03-09T07:00:00Z"});
  assert.equal((await f.request(f.owner,"/items?"+q)).data.items.length,1);
  q.set("from","2026-03-09T07:00:00Z");q.set("to","2026-03-10T07:00:00Z");assert.equal((await f.request(f.owner,"/items?"+q)).data.items.length,0);
  for(const invalid of [{...event,endsAt:event.startsAt},{...event,timeZone:"Not/A_Zone"},{...event,startsAt:"2026-02-30T00:00:00Z"}])assert.equal((await f.create(f.owner,{type:"event",metadata:{event:invalid}})).status,400);
  assert.equal((await f.create(f.owner,{type:"event",metadata:{event:{...event,startsAt:"2026-03-08T10:00:00-07:00"}}})).status,400,'All-day boundaries match the declared timezone');
  assert.equal((await f.create(f.owner,{type:"event"})).status,400);
  assert.equal((await f.create(f.owner,{type:"task",metadata:{event}})).status,400);
  assert.equal((await f.request(f.owner,"/items?from=bad")).status,400);
});

test("whiteboards and pipeline records persist typed bounded content",async t=>{
  const f=await fixture(t),stroke={color:"purple",width:3,points:[{x:0,y:0},{x:0.5,y:1}]};
  const r=await f.create(f.owner,{type:"whiteboard",metadata:{details:"Board",strokes:[stroke]}});assert.equal(r.status,201);
  assert.deepEqual((await f.request(f.owner,"/items/"+r.data.item.id)).data.item.metadata.strokes,[stroke]);
  for(const invalid of [{...stroke,points:[{x:-1,y:0}]},{...stroke,width:100},{...stroke,color:"url(unknown)"}])assert.equal((await f.create(f.owner,{type:"whiteboard",metadata:{strokes:[invalid]}})).status,400);
  assert.equal((await f.create(f.owner,{type:"whiteboard",metadata:{strokes:Array.from({length:129},()=>stroke)}})).status,400);
  const deal=await f.create(f.owner,{type:"deal",metadata:{stage:"proposal",details:"Fictional opportunity"}});assert.equal(deal.status,201);
  assert.equal((await f.request(f.owner,"/items/"+deal.data.item.id,"PATCH",f.patch(deal.data.item,{metadata:{stage:"won",details:"Done"}}))).data.item.metadata.stage,"won");
  assert.equal((await f.create(f.owner,{type:"note",metadata:{stage:"won"}})).status,400);
});

test("project links stay within the same accessible workspace and legacy private rows remain editable",async t=>{
  const f=await fixture(t),project=(await f.create(f.owner,{type:"project"})).data.item;
  assert.equal((await f.create(f.owner,{metadata:{projectId:project.id}})).status,201);
  assert.equal((await f.create(f.outsider,{metadata:{projectId:project.id}})).status,404);
  const legacy=randomUUID();f.db.prepare('INSERT INTO "WorkspaceItem" (id,workspaceId,type,title,status) VALUES (?,?,\'note\',\'Legacy private note\',\'open\')').run(legacy,f.owner+":personal");
  const row=(await f.request(f.owner,"/items/"+legacy)).data.item;assert.equal(row.revision,1);
  assert.equal((await f.request(f.owner,"/items/"+legacy,"PATCH",f.patch(row,{title:"Updated legacy"}))).status,200);
  assert.equal((await f.create(f.owner,{type:"unknown"})).status,400);
  assert.equal((await f.create(f.owner,{ownerId:f.outsider})).status,400);
  assert.equal((await f.create(f.owner,{accountId:f.outsider})).status,403);
});

test("account export and erasure include all owned workspace content without another owner's private records",async t=>{
  const f=await fixture(t),a=randomUUID(),b=randomUUID();
  const personal=(await f.create(f.owner,{title:"Owner personal"})).data.item;
  const foreign=(await f.create(f.outsider,{title:"Other private"})).data.item;
  await f.request(f.owner,"/spaces","POST",{id:a,title:"Owned team"});
  await f.request(f.outsider,"/spaces","POST",{id:b,title:"Other team"});
  await f.request(f.owner,"/spaces/"+a+"/members","POST",{oneWayId:"OW-Editor",role:"editor"});
  await f.request(f.outsider,"/spaces/"+b+"/members","POST",{oneWayId:"OW-Owner",role:"viewer"});
  const team=(await f.create(f.editor,{workspaceId:a,type:"whiteboard",title:"Owned board"})).data.item;
  const otherTeam=(await f.create(f.outsider,{workspaceId:b,title:"Other team content"})).data.item;
  const data=JSON.stringify(await exportWorkspaceOwner(f.prisma,f.owner));
  assert.ok(data.includes(personal.id)&&data.includes(team.id));
  assert.equal(data.includes(foreign.id)||data.includes(otherTeam.id),false);
  assert.ok(data.includes(b),'Own membership metadata is exportable without the other team content');
  await purgeWorkspaceOwner(f.prisma,f.owner);await purgeWorkspaceOwner(f.prisma,f.owner);
  assert.equal(f.db.prepare('SELECT count(*) n FROM "WorkspaceItem" WHERE id IN (?,?)').get(personal.id,team.id)?.n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM "WorkspaceItem" WHERE id IN (?,?)').get(foreign.id,otherTeam.id)?.n,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM "WorkspaceMemberV1" WHERE userId=? OR workspaceId=?').get(f.owner,a)?.n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM "WorkspaceSpaceV1" WHERE id=?').get(b)?.n,1);
});
