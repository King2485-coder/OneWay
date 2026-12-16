import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
const dir=mkdtempSync(join(tmpdir(),'oneway-recording-private-')),database='file:'+join(dir,'synthetic.db'),secret=randomBytes(48).toString('hex');
process.env.NODE_ENV='test';process.env.DATABASE_URL=database;process.env.JWT_AUTH_REQUIRED='false';process.env.JWT_SECRET=secret;delete process.env.ONEWAY_DEV_AUTH_TOKEN;
const db=new PrismaClient({datasources:{db:{url:database}}});
let server:ReturnType<express.Express['listen']>,base='',clock=Date.now(),starts=0,stops=0,downloads=0,failStart=false;
let beforeStart:(()=>Promise<void>)|undefined;
let beforeDownload:(()=>Promise<void>)|undefined;
const token=(id:string)=>jwt.sign({},secret,{subject:id,expiresIn:3600});
async function request(id:string,path:string,method='GET',body?:unknown,prefix='/recordings',authorization?:string){
 const response=await fetch(base+prefix+path,{method,headers:{'content-type':'application/json',...(id?{authorization:authorization??'Bearer '+token(id)}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const type=response.headers.get('content-type')??'';return{status:response.status,cache:response.headers.get('cache-control'),data:type.includes('json')?await response.json():await response.text()};
}
async function pair(roomPrefix='legacy-unprotected-'){
 const owner=randomUUID(),peer=randomUUID(),other=randomUUID(),id=randomUUID();
 for(const user of [owner,peer,other])await db.user.create({data:{id:user,displayName:'Synthetic caller'}});
 await db.callSession.create({data:{id,roomName:roomPrefix+id,callerUserId:owner,calleeUserId:peer,networkType:'legacy_unprotected',status:'connected'}});
 return{owner,peer,other,id};
}
async function allow(p:Awaited<ReturnType<typeof pair>>){for(const id of [p.owner,p.peer])assert.equal((await request(id,'/consent','POST',{callId:p.id,allow:true})).status,200);}
before(async()=>{
 writeFileSync(join(dir,'synthetic.db'),'');const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{encoding:'utf8',env:process.env});assert.equal(setup.status,0,setup.stderr);
 global.__prisma=db;const{recordingsRouter}=await import('../src/routes/recordings');
 const provider=()=>({async start(){starts++;await beforeStart?.();if(failStart)throw new Error('synthetic provider failure');return'egress-'+randomUUID()},async stop(){stops++}});
 const download=async()=>{downloads++;await beforeDownload?.();return{stream:Readable.from(Buffer.from('synthetic private bytes')),bytes:23}};
 const app=express();app.use(express.json());app.use('/recordings',recordingsRouter({db,enabled:true,privateStorageConfirmed:true,provider,download,now:()=>clock}));
 app.use('/disabled',recordingsRouter({db,enabled:false,privateStorageConfirmed:true,provider,download,now:()=>clock}));
 app.use('/unconfirmed-storage',recordingsRouter({db,enabled:true,privateStorageConfirmed:false,provider,download,now:()=>clock}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await db.$disconnect();delete global.__prisma;rmSync(dir,{recursive:true,force:true});});
test('requires an active JWT and keeps execution/private storage gates truthful',async()=>{
 const p=await pair();assert.equal((await request('','/status')).status,401);
 assert.equal((await request(p.owner,'/status','GET',undefined,'/recordings','Bearer dev:'+p.owner)).status,401);
 assert.equal((await request(p.owner,'/status')).data.enabled,true);
 assert.equal((await request(p.owner,'/status','GET',undefined,'/disabled')).data.enabled,false);
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id},'/disabled')).status,503);
 assert.equal((await request(p.owner,'/consent','POST',{callId:p.id,allow:true},'/unconfirmed-storage')).status,503);
 await db.user.update({where:{id:p.owner},data:{loginDisabledAt:new Date()}});assert.equal((await request(p.owner,'/status')).status,403);
});
test('room names and outsider identities never authorize capture or disclosure',async()=>{
 const p=await pair(),before=starts;
 assert.equal((await request(p.owner,'/start','POST',{roomName:'someone-elses-room'})).status,400);
 for(const path of ['/start','/consent'])assert.equal((await request(p.other,path,'POST',{callId:p.id,...(path==='/consent'?{allow:true}:{})})).status,404);
 assert.deepEqual((await request(p.other,'/')).data,[]);assert.equal(starts,before);
});
test('unanimous bound consent is required, duplicate starts blocked, and private assets are participant-scoped',async()=>{
 const p=await pair(),before=starts;
 assert.equal((await request(p.owner,'/consent','POST',{callId:p.id,allow:true})).data.allParticipantsConsented,false);
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).data.error,'all_participant_consent_required');
 await request(p.peer,'/consent','POST',{callId:p.id,allow:true});const begun=await request(p.owner,'/start','POST',{callId:p.id});assert.equal(begun.status,200);assert.equal(starts,before+1);
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).status,409);assert.equal(starts,before+1);
 assert.equal((await request(p.other,'/stop','POST',{egressId:begun.data.egressId})).status,404);
 assert.equal((await request(p.other,'/'+begun.data.id+'/audio')).status,404);
 const own=await request(p.owner,'/');assert.equal(own.cache,'private, no-store');assert.equal(own.data.find((r:any)=>r.id===begun.data.id).fileUrl,'/api/recordings/'+begun.data.id+'/audio');assert.equal(JSON.stringify(own.data).includes('private-recording:'),false);
 assert.equal((await request(p.peer,'/stop','POST',{egressId:begun.data.egressId})).status,200);
 assert.equal((await request(p.peer,'/'+begun.data.id+'/audio')).status,200);
 const d=downloads;await db.user.update({where:{id:p.owner},data:{publicProfileHiddenAt:new Date()}});assert.equal((await request(p.peer,'/'+begun.data.id+'/audio')).status,409);assert.equal(downloads,d);
});
test('native and protected conversation calls cannot gain a server recording processor',async()=>{
 const native=await pair('ow-call-'),p=await pair(),before=starts;
 await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:p.owner},{userId:p.peer}]}}});
 for(const c of [native,p])for(const path of ['/consent','/start'])assert.equal((await request(c.owner,path,'POST',{callId:c.id,...(path==='/consent'?{allow:true}:{})})).status,409);
 assert.equal(starts,before);
});
test('expired or changed consent never starts capture',async()=>{
 const p=await pair();await allow(p);clock+=300001;const before=starts;
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).status,409);assert.equal(starts,before);
 await allow(p);await db.callSession.update({where:{id:p.id},data:{calleeUserId:p.other}});assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).status,409);assert.equal(starts,before);
});
test('provider uncertainty is durable and cannot trigger a blind second start',async()=>{
 const p=await pair();await allow(p);const before=starts;failStart=true;
 try{assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).data.error,'recording_start_unconfirmed');}finally{failStart=false}
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).status,409);assert.equal(starts,before+1);
});
test('consent withdrawal stops an active recording',async()=>{
 const p=await pair();await allow(p);const begun=await request(p.owner,'/start','POST',{callId:p.id}),before=stops;
 assert.equal((await request(p.peer,'/consent','POST',{callId:p.id,allow:false})).status,200);assert.equal(stops,before+1);
 assert.equal((await db.recording.findUnique({where:{id:begun.data.id}}))?.status,'completed');
});
test('withdrawal during a start makes the late result uncertain and stops the provider',async()=>{
 const p=await pair();await allow(p);let release!:()=>void,entered!:()=>void;
 const inStart=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);beforeStart=async()=>{entered();await wait};
 const pending=request(p.owner,'/start','POST',{callId:p.id});await inStart;const before=stops;
 await request(p.peer,'/consent','POST',{callId:p.id,allow:false});release();
 try{assert.equal((await pending).status,503);assert.equal(stops,before+1);}finally{beforeStart=undefined}
 assert.equal((await request(p.owner,'/start','POST',{callId:p.id})).status,409);
});


test("account revocation during recording storage I/O prevents any private bytes",async()=>{
 const p=await pair();await allow(p);const begun=await request(p.owner,'/start','POST',{callId:p.id});
 await request(p.peer,'/stop','POST',{egressId:begun.data.egressId});
 beforeDownload=async()=>{await db.user.update({where:{id:p.peer},data:{loginDisabledAt:new Date()}})};
 try {const result=await request(p.owner,'/'+begun.data.id+'/audio');assert.equal(result.status,409);assert.equal(JSON.stringify(result.data).includes('synthetic private bytes'),false)}
 finally {beforeDownload=undefined}
});


test("private recording export and deletion preserve exact bindings across a storage outage",async()=>{
 const {purgePrivateRecordingsOwner,exportPrivateRecordingsOwner}=await import('../src/routes/recordings');
 const p=await pair();await allow(p);const begun=await request(p.owner,'/start','POST',{callId:p.id});
 const exported=JSON.stringify(await exportPrivateRecordingsOwner(db,p.owner));assert.ok(exported.includes(begun.data.id));
 for(const secret of ['objectKey','scope','egressId','participants','private-recording:'])assert.equal(exported.includes(secret),false);
 assert.deepEqual(await exportPrivateRecordingsOwner(db,p.other),[]);
 let stopCount=0,deleteCount=0,fail=true;
 const options={provider:()=>({start:async()=>assert.fail('Deletion never starts capture'),stop:async()=>{stopCount++}}),deleteObject:async(key:string)=>{assert.match(key,/^recordings\//);deleteCount++;if(fail)throw Error('fictional storage outage')}};
 await assert.rejects(purgePrivateRecordingsOwner(db,p.peer,options),/fictional storage outage/);
 assert.equal(stopCount,1);assert.equal((await db.recording.findUnique({where:{id:begun.data.id}}))?.status,'deletion_ready');
 assert.equal((await request(p.owner,'/'+begun.data.id+'/audio')).status,409);
 fail=false;await purgePrivateRecordingsOwner(db,p.peer,options);await purgePrivateRecordingsOwner(db,p.peer,options);
 assert.equal(stopCount,1);assert.equal(deleteCount,2);assert.equal(await db.recording.findUnique({where:{id:begun.data.id}}),null);
});
