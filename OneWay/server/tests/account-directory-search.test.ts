import assert from "node:assert/strict";
import {after, before, test} from "node:test";
import {randomUUID} from "node:crypto";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {spawnSync} from "node:child_process";
import express from "express";
import {PrismaClient} from "@prisma/client";

// Synthetic process only: the real database and provider services are not used.
const directory=mkdtempSync(join(tmpdir(),"oneway-account-directory-"));
const database="file:"+join(directory,"test.db");
const globalDatabase=join(directory,"global-client-must-not-be-used.db");
process.env.DATABASE_URL=database;
process.env.NODE_ENV="test";
const db=new PrismaClient({datasources:{db:{url:database}}});
let server:ReturnType<express.Express["listen"]>,base:string;
const viewer=randomUUID(),target=randomUUID(),quiet=randomUUID();
let chirpSequence=700000000;

async function createAccount(id:string,handle:string,name:string) {
  const chirpId="OW"+(chirpSequence++);
  await db.user.create({data:{id,displayName:name,email:id+"@login.invalid",
    passwordHash:"SYNTHETIC_PASSWORD_NEVER_RETURN",chirpId,chirpIdNormalized:chirpId}});
  await db.oneWayIdentity.create({data:{userId:id,onewayId:"@"+handle,
    displayName:name,emailAlias:handle+"@oneway.app",username:"hidden_"+handle}});
}

before(async()=>{
  writeFileSync(join(directory,"test.db"),"");
  const setup=spawnSync(process.execPath,[resolve("node_modules/prisma/build/index.js"),"db","push",
    "--skip-generate","--schema",resolve("prisma/schema.prisma")],
    {env:{...process.env,DATABASE_URL:database},encoding:"utf8"});
  assert.equal(setup.status,0,setup.stderr);
  await db.$executeRawUnsafe('CREATE TABLE "PrivacySetting" ("id" TEXT PRIMARY KEY,"userId" TEXT,"key" TEXT,"value" TEXT,"updatedAt" DATETIME,UNIQUE("userId","key"))');
  await createAccount(viewer,"directory_viewer","Directory Viewer");
  await createAccount(target,"b2m","RoadRunner");
  await createAccount(quiet,"quiet_directory","Quiet Directory");
  await db.socialProfile.create({data:{userId:quiet,handle:"private_social_handle",
    displayName:"PRIVATE_SOCIAL_NAME",bio:"PRIVATE_SOCIAL_BIO",discoverable:false}});
  // The injected directory client is the only allowed database. An accidental
  // global loadPublicIdentity call would create/use this separate trap file.
  process.env.DATABASE_URL="file:"+globalDatabase;
  const {usersRouter}=await import("../src/routes/users");
  const app=express();
  app.use("/api/users",usersRouter({db,authenticate:(req,res,next)=>{
    const owner=req.header("x-test-owner");
    if(!owner){res.status(401).json({error:"unauthenticated"});return;}
    (req as express.Request&{userId:string}).userId=owner;next();
  }}));
  app.use((_error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
    res.status(503).json({error:"directory_unavailable"});
  });
  server=app.listen(0,"127.0.0.1");
  await new Promise<void>(done=>server.once("listening",done));
  base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api/users`;
});

after(async()=>{
  if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
  await db.$disconnect();
  const {shutdownDb}=await import("../src/lib/db");await shutdownDb();
  rmSync(directory,{recursive:true,force:true});
});

async function search(q:string,owner:string|null=viewer) {
  const response=await fetch(base+"/search?q="+encodeURIComponent(q),{
    headers:owner?{"x-test-owner":owner}:{}});
  return {status:response.status,data:await response.json() as any,cache:response.headers.get("cache-control")};
}
function ids(result:Awaited<ReturnType<typeof search>>):string[]{return result.data.users.map((user:{id:string})=>user.id);}

test("search keeps authentication and marks populated and empty privacy-version responses",async()=>{
  assert.equal((await search("RoadRunner",null)).status,401);
  for(const query of ["", "not_present_anywhere", "RoadRunner"]){
    const result=await search(query);assert.equal(result.status,200);
    assert.equal(result.data.directoryPrivacyVersion,1);
    assert.ok(Array.isArray(result.data.users));assert.match(result.cache!,/private.*no-store/);
  }
});

test("ordinary account without a social profile is found by public name and OneWay ID",async()=>{
  assert.equal(await db.socialProfile.count({where:{userId:target}}),0);
  for(const query of ["RoadRunner","roadrunner","@b2m"]){
    const result=await search(query);assert.deepEqual(ids(result),[target]);
    assert.equal(result.data.users[0].displayName,"RoadRunner");
    assert.equal(result.data.users[0].friendshipState,"none");
  }
  assert.equal(await db.socialProfile.count({where:{userId:target}}),0,"Search must not create or publish a profile");
  assert.equal(await db.oneWayContact.count(),0,"Search must not send or accept a request");
});

test("legacy accounts use existing public account metadata without creating identity or Chirp IDs",async()=>{
  const legacy=randomUUID(),withoutChirp=randomUUID();
  await db.user.createMany({data:[{id:legacy,displayName:"LegacyExistingChirp",email:"private_legacy@login.invalid",
    passwordHash:"SYNTHETIC",chirpId:"OW-777-888",chirpIdNormalized:null},
    {id:withoutChirp,displayName:"LegacyMissingChirp",email:"private_empty@login.invalid",passwordHash:"SYNTHETIC"}]});
  const select={id:true,displayName:true,chirpId:true,chirpIdNormalized:true,chirpIdCreatedAt:true,updatedAt:true};
  const before=await db.user.findMany({where:{id:{in:[legacy,withoutChirp]}},select,orderBy:{id:"asc"}});
  for(const [query,id,chirpId] of [["LegacyExistingChirp",legacy,"OW-777-888"],
    ["OW-777-888",legacy,"OW-777-888"],["ow-777-888",legacy,"OW-777-888"],
    ["LegacyMissingChirp",withoutChirp,null]] as const){
    const result=await search(query);assert.deepEqual(ids(result),[id]);
    const row=result.data.users[0];assert.equal(row.chirpId,chirpId);assert.equal(row.onewayId,null);
    assert.equal(row.emailAlias,null);assert.equal(row.username,null);assert.equal(row.primaryNumber,null);
    assert.equal(row.isOneWayReachable,false);assert.equal(result.data.directoryPrivacyVersion,1);
    assert.doesNotMatch(JSON.stringify(row),/private_legacy|private_empty|login.invalid|SYNTHETIC/);
  }
  assert.deepEqual(await db.user.findMany({where:{id:{in:[legacy,withoutChirp]}},select,orderBy:{id:"asc"}}),before);
  assert.equal(await db.oneWayIdentity.count({where:{userId:{in:[legacy,withoutChirp]}}}),0);
  assert.equal(existsSync(globalDatabase),false,"No global client lookup or identity creation is permitted");
});

test("identity-backed account with no Chirp ID returns null without assigning one",async()=>{
  const id=randomUUID();await createAccount(id,"without_chirp","IdentityMissingChirp");
  await db.user.update({where:{id},data:{chirpId:null,chirpIdNormalized:null,chirpIdCreatedAt:null}});
  const before=await db.user.findUnique({where:{id},select:{chirpId:true,chirpIdNormalized:true,chirpIdCreatedAt:true,updatedAt:true}});
  const result=await search("@without_chirp");assert.deepEqual(ids(result),[id]);
  assert.equal(result.data.users[0].chirpId,null);
  assert.deepEqual(await db.user.findUnique({where:{id},select:{chirpId:true,chirpIdNormalized:true,chirpIdCreatedAt:true,updatedAt:true}}),before);
  assert.equal(existsSync(globalDatabase),false);
});

test("legacy metadata cannot bypass ghost mode, reverse blocks or disabled-login exclusion",async()=>{
  const id=randomUUID();await db.user.create({data:{id,displayName:"LegacyPrivacyFixture"}});
  await db.$executeRawUnsafe('INSERT INTO "PrivacySetting" ("id","userId","key","value") VALUES (?,?,?,?)',randomUUID(),id,"account.ghostMode","true");
  assert.deepEqual(ids(await search("LegacyPrivacyFixture")),[]);
  await db.$executeRawUnsafe('DELETE FROM "PrivacySetting" WHERE "userId"=?',id);
  await db.oneWayContact.create({data:{userId:id,contactUserId:viewer,status:"blocked"}});
  assert.deepEqual(ids(await search("LegacyPrivacyFixture")),[]);
  await db.oneWayContact.deleteMany({where:{userId:id}});
  await db.user.update({where:{id},data:{loginDisabledAt:new Date()}});
  assert.deepEqual(ids(await search("LegacyPrivacyFixture")),[]);
  assert.equal(await db.oneWayIdentity.count({where:{userId:id}}),0);
  assert.equal(existsSync(globalDatabase),false);
});

test("private social fields and login credentials never become account search fields or output",async()=>{
  const result=await search("Quiet Directory");assert.deepEqual(ids(result),[quiet]);
  assert.equal(result.data.users[0].displayName,"Quiet Directory");
  assert.doesNotMatch(JSON.stringify(result.data),/PRIVATE_SOCIAL|private_social_handle|login.invalid|SYNTHETIC_PASSWORD|bio|avatar/);
  for(const query of ["PRIVATE_SOCIAL_NAME","PRIVATE_SOCIAL_BIO","private_social_handle"])
    assert.deepEqual(ids(await search(query)),[]);
});

test("hidden handles, aliases, numbers and usernames neither match nor appear",async()=>{
  await db.oneWayIdentity.update({where:{userId:target},data:{showOneWayId:false,showEmailAlias:false,
    showNumbers:false,usernameHidden:true,username:"private_username"}});
  await db.userNumber.create({data:{userId:target,number:"+15551234567",isPrimary:true}});
  for(const query of ["@b2m","b2m@oneway.app","15551234567","private_username"])
    assert.deepEqual(ids(await search(query)),[],query);
  const result=await search("RoadRunner"),row=result.data.users[0];
  assert.equal(row.id,target);assert.equal(row.onewayId,null);assert.equal(row.emailAlias,null);
  assert.equal(row.primaryNumber,null);assert.equal(row.username,null);assert.equal(row.matchedIdentifier,null);
  assert.equal(row.isOneWayReachable,false,"A hidden stored number cannot create a reachable hint");
  await db.oneWayIdentity.update({where:{userId:target},data:{showOneWayId:true}});
});

test("visible username, alias and number retain their existing searchable projection",async()=>{
  await db.oneWayIdentity.update({where:{userId:target},data:{usernameHidden:false,username:"VisibleRunner",
    showEmailAlias:true,showNumbers:true}});
  for(const query of ["VisibleRunner","b2m@oneway.app","15551234567"]){
    const result=await search(query);assert.deepEqual(ids(result),[target]);
    assert.equal(result.data.users[0].username,"VisibleRunner");
    assert.equal(result.data.users[0].emailAlias,"b2m@oneway.app");
    assert.equal(result.data.users[0].primaryNumber,"+15551234567");
  }
  await db.oneWayIdentity.update({where:{userId:target},data:{usernameHidden:true,showEmailAlias:false,showNumbers:false}});
});

test("ghost mode excludes even an exact known ID and an existing connected contact",async()=>{
  await db.oneWayContact.createMany({data:[{userId:viewer,contactUserId:target,status:"connected"},
    {userId:target,contactUserId:viewer,status:"connected"}]});
  await db.$executeRawUnsafe('INSERT INTO "PrivacySetting" ("id","userId","key","value") VALUES (?,?,?,?)',randomUUID(),target,"account.ghostMode","true");
  for(const query of ["RoadRunner","@b2m",target])assert.deepEqual(ids(await search(query)),[]);
  await db.$executeRawUnsafe('DELETE FROM "PrivacySetting" WHERE "userId"=?',target);
  await db.oneWayContact.deleteMany();
});

test("social, contact, friendship and shop blocks exclude either direction before the result limit",async()=>{
  // SocialBlock references social profiles. Add private profiles only for this
  // fixture; earlier checks establish that ordinary directory search needs none.
  for(const [userId,handle] of [[viewer,"block_viewer"],[target,"block_target"]])
    await db.socialProfile.create({data:{userId,handle,displayName:"PRIVATE_BLOCK_FIXTURE",discoverable:false}});
  for(const reverse of [false,true]){
    const left=reverse?target:viewer,right=reverse?viewer:target;
    for(const kind of ["social","contact","friendship","shop"]){
      if(kind==="social")await db.socialBlock.create({data:{blockerId:left,blockedId:right}});
      if(kind==="contact")await db.oneWayContact.create({data:{userId:left,contactUserId:right,status:"blocked"}});
      if(kind==="friendship")await db.friendship.create({data:{requesterUserId:left,recipientUserId:right,
        pairKey:[left,right].sort().join(":"),status:"blocked"}});
      if(kind==="shop")await db.shopBlockedUser.create({data:{userId:left,blockedUserId:right}});
      assert.deepEqual(ids(await search("@b2m")),[],kind+" reverse="+reverse);
      await db.socialBlock.deleteMany();await db.oneWayContact.deleteMany();
      await db.friendship.deleteMany();await db.shopBlockedUser.deleteMany();
    }
  }
  assert.deepEqual(ids(await search("@b2m")),[target]);
});

test("inactive, hidden and login-disabled targets cannot be found",async()=>{
  for(const data of [{accountStatus:"deleted"},{publicProfileHiddenAt:new Date()},{loginDisabledAt:new Date()}]){
    await db.user.update({where:{id:target},data});assert.deepEqual(ids(await search("@b2m")),[]);
    await db.user.update({where:{id:target},data:{accountStatus:"active",publicProfileHiddenAt:null,loginDisabledAt:null}});
  }
});

test("inactive, hidden and login-disabled authenticated viewers cannot search",async()=>{
  for(const data of [{accountStatus:"deleted"},{publicProfileHiddenAt:new Date()},{loginDisabledAt:new Date()}]){
    await db.user.update({where:{id:viewer},data});
    const result=await search("@b2m");assert.equal(result.status,401);assert.equal(result.data.error,"account_not_active");
    await db.user.update({where:{id:viewer},data:{accountStatus:"active",publicProfileHiddenAt:null,loginDisabledAt:null}});
  }
});

test("request states retain the existing wire values without granting connection",async()=>{
  for(const [status,direction,expected] of [["pending","outgoing","pendingOutgoing"],
    ["pending","incoming","pendingIncoming"],["connected","incoming","accepted"],["removed","outgoing","none"]]){
    await db.oneWayContact.create({data:{userId:viewer,contactUserId:target,status,direction}});
    const result=await search("@b2m");assert.equal(result.data.users[0].friendshipState,expected);
    assert.equal(await db.oneWayContact.count(),1);
    await db.oneWayContact.deleteMany();
  }
});

test("self remains excluded and result limit remains twenty eligible accounts",async()=>{
  assert.deepEqual(ids(await search("@directory_viewer")),[]);
  for(let i=0;i<23;i++)await createAccount(randomUUID(),"limit_"+i,"LimitFixture "+i);
  const result=await search("LimitFixture");assert.equal(result.data.users.length,20);
  assert.equal(new Set(ids(result)).size,20);assert.equal(result.data.directoryPrivacyVersion,1);
});

test("a failed privacy lookup yields no partial directory result",async()=>{
  await db.$executeRawUnsafe('ALTER TABLE "PrivacySetting" RENAME TO "PrivacySettingUnavailable"');
  const result=await search("@b2m");assert.equal(result.status,503);assert.equal(result.data.users,undefined);
  await db.$executeRawUnsafe('ALTER TABLE "PrivacySettingUnavailable" RENAME TO "PrivacySetting"');
});
