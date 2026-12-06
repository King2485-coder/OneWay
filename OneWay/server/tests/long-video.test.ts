import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';import {Readable} from 'node:stream';import express from 'express';import {PrismaClient} from '@prisma/client';
import {videosRouter} from '../src/routes/videos';import {inspectVideo,VIDEO_MAX_SECONDS,VIDEO_CHUNK_BYTES,VIDEO_MAX_BYTES} from '../src/services/VideoPolicy';
process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
const directory=mkdtempSync(join(tmpdir(),'oneway-video-')),database='file:'+join(directory,'test.db'),db=new PrismaClient({datasources:{db:{url:database}}});
const objects=new Map<string,Buffer>(),storage={put:async(key:string,body:any)=>{assert.ok(Buffer.isBuffer(body));objects.set(key,Buffer.from(body));return{key,bytes:body.length};},read:async(key:string)=>objects.has(key)?{stream:Readable.from([objects.get(key)!]),bytes:objects.get(key)!.length,contentType:'application/octet-stream'}:null,delete:async(key:string)=>{objects.delete(key);},presignedUploadUrl:async()=>{throw Error('no public upload');},presignedDownloadUrl:async()=>{throw Error('no public playback');}};
let server:any,base='',time=Date.now(),diskBusy=false;
function box(name:string,data:Buffer){const h=Buffer.alloc(8);h.writeUInt32BE(data.length+8);h.write(name,4);return Buffer.concat([h,data]);}
function movie(seconds=1800,bytes=2*VIDEO_CHUNK_BYTES+500){const mvhd=Buffer.alloc(20);mvhd.writeUInt32BE(1000,12);mvhd.writeUInt32BE(seconds*1000,16);const hdlr=Buffer.alloc(12);hdlr.write('vide',8);return Buffer.concat([box('ftyp',Buffer.from('mp42\0\0\0\0isom')),box('moov',Buffer.concat([box('mvhd',mvhd),box('trak',box('mdia',box('hdlr',hdlr)))])),box('mdat',Buffer.alloc(bytes,73))]);}
function start(){const app=express();app.use(express.json({limit:'32kb'}));app.use('/videos',videosRouter({db,storage,clock:()=>time,space:async()=>{if(diskBusy)throw Object.assign(new Error(),{status:503});},authenticate:(req,res,next)=>{const user=req.header('x-test-user');if(!user){res.status(401).end();return;}(req as any).userId=user;next();}}));server=app.listen(0,'127.0.0.1');}
async function request(owner:string,path='',method='GET',body?:unknown,headers:Record<string,string>={}){return fetch(base+path,{method,headers:{...(owner?{'x-test-user':owner}:{}),'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json',...headers},body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)});}
async function upload(owner:string,bytes:Buffer){const id=randomUUID();assert.equal((await request(owner,'/uploads','POST',{id,byteCount:bytes.length})).status,201);for(let offset=0;offset<bytes.length;offset+=VIDEO_CHUNK_BYTES){const response=await request(owner,'/uploads/'+id+'/chunk','PUT',bytes.subarray(offset,offset+VIDEO_CHUNK_BYTES),{'x-oneway-upload-offset':String(offset)});assert.equal(response.status,200,await response.text());}return id;}
before(async()=>{
 writeFileSync(join(directory,'test.db'),'');const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});assert.equal(setup.status,0,setup.stderr);
 await db.$executeRawUnsafe('CREATE TABLE "PrivacySetting" ("id" TEXT PRIMARY KEY,"userId" TEXT,"key" TEXT,"value" TEXT,"updatedAt" DATETIME,UNIQUE("userId","key"))');
 for(const user of ['alice','bob','outsider'])await db.user.create({data:{id:user,displayName:user,email:user+'@test.invalid'}});
 for(const [a,b] of [['alice','bob'],['bob','alice']])await db.oneWayContact.create({data:{userId:a,contactUserId:b,status:'connected'}});
 await db.socialProfile.create({data:{userId:'bob',handle:'bob_video',displayName:'Bob',discoverable:false}});
 await db.socialProfile.create({data:{userId:'alice',handle:'video_test',displayName:'Alice',discoverable:true}});
 start();await new Promise<void>(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}/videos`;
});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await db.$disconnect();rmSync(directory,{recursive:true,force:true});});
test('container policy accepts 30 minutes and rejects longer, malformed and oversized input',async()=>{
 const valid=movie();assert.equal((await inspectVideo(valid.length,async(o,n)=>valid.subarray(o,o+n))).duration,1800);
 const long=movie(1801);await assert.rejects(inspectVideo(long.length,async(o,n)=>long.subarray(o,o+n)));
 await assert.rejects(inspectVideo(VIDEO_MAX_BYTES+1,async()=>Buffer.alloc(0)));
 await assert.rejects(inspectVideo(64,async()=>Buffer.alloc(16)));
});
test('resumable upload survives router restart, stays private until publish and supports authenticated ranges',async()=>{
 assert.equal((await request('')).status,401);const data=movie(),id=randomUUID();
 try{
  assert.equal((await request('alice','/uploads','POST',{id,byteCount:data.length})).status,201);
  assert.equal((await request('outsider','/uploads/'+id)).status,404);
  assert.equal((await request('alice','/uploads/'+id+'/chunk','PUT',data.subarray(VIDEO_CHUNK_BYTES,2*VIDEO_CHUNK_BYTES),{'x-oneway-upload-offset':String(VIDEO_CHUNK_BYTES)})).status,409);
  const first=data.subarray(0,VIDEO_CHUNK_BYTES);
  for(let i=0;i<2;i++)assert.equal((await request('alice','/uploads/'+id+'/chunk','PUT',first,{'x-oneway-upload-offset':'0'})).status,200);
  const changed=Buffer.from(first);changed[0]^=1;assert.equal((await request('alice','/uploads/'+id+'/chunk','PUT',changed,{'x-oneway-upload-offset':'0'})).status,409);
  await new Promise<void>(r=>server.close(()=>r()));start();await new Promise<void>(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}/videos`;
  assert.equal((await (await request('alice','/uploads/'+id)).json()).receivedBytes,VIDEO_CHUNK_BYTES);
  for(let offset=VIDEO_CHUNK_BYTES;offset<data.length;offset+=VIDEO_CHUNK_BYTES)assert.equal((await request('alice','/uploads/'+id+'/chunk','PUT',data.subarray(offset,offset+VIDEO_CHUNK_BYTES),{'x-oneway-upload-offset':String(offset)})).status,200);
  assert.equal((await request('alice','/uploads/'+id+'/complete','POST',{})).status,200);
  assert.deepEqual((await (await request('bob')).json()).videos,[]);
  assert.equal((await request('bob','/'+id+'/media')).status,404);
  assert.equal((await request('alice','/uploads/'+id+'/publish','POST',{caption:'Thirty minute test',visibility:'friends',kind:'video'})).status,201);
  assert.equal((await (await request('bob')).json()).videos.length,1);assert.equal((await (await request('outsider')).json()).videos.length,0);
  const response=await request('bob','/'+id+'/media','GET',undefined,{Range:'bytes=1048500-1048700'});assert.equal(response.status,206);assert.equal(response.headers.get('content-range'),`bytes 1048500-1048700/${data.length}`);assert.deepEqual(Buffer.from(await response.arrayBuffer()),data.subarray(1048500,1048701));
  assert.equal((await request('','/'+id+'/media')).status,401);
  assert.equal((await request('bob','/'+id+'/media','GET',undefined,{Range:'bytes=0-999999999'})).status,416);
  assert.ok([...objects.values()].every(b=>!b.includes(Buffer.alloc(100,73))),'stored chunks are ciphertext');
  const report=await request('bob','/'+id+'/report','POST',{reason:'spam'});assert.equal(report.status,201);assert.ok((await report.json()).reportId);
  assert.equal((await request('outsider','/'+id+'/report','POST',{reason:'spam'})).status,404);
  await db.socialBlock.create({data:{blockerId:'alice',blockedId:'bob'}});assert.equal((await request('bob','/'+id+'/media')).status,404);await db.socialBlock.deleteMany();
  assert.equal((await request('bob','/'+id+'/block','POST',{})).status,200);assert.equal((await request('bob','/'+id+'/media')).status,404);
  await db.oneWayContact.update({where:{userId_contactUserId:{userId:'bob',contactUserId:'alice'}},data:{status:'connected',blockedAt:null}});
 }finally{await request('alice','/'+id,'DELETE');}
});
test('invalid media cannot publish; quotas, oversized chunks, corruption and expired uploads fail closed',async()=>{
 const data=movie(),id=await upload('alice',data);
 try{
  assert.equal((await request('alice','/uploads/'+id+'/publish','POST',{caption:'',visibility:'everyone',kind:'video'})).status,409);
  assert.equal((await request('alice','/uploads','POST',{id:randomUUID(),byteCount:64})).status,429);
  assert.equal((await request('alice','/uploads/'+id+'/chunk','PUT',Buffer.alloc(VIDEO_CHUNK_BYTES+1),{'x-oneway-upload-offset':'0'})).status,413);
  const key=(await db.$queryRawUnsafe<{storageKey:string}[]>('SELECT "storageKey" FROM "LongVideoChunk" WHERE "uploadId"=? LIMIT 1',id))[0].storageKey;objects.set(key,Buffer.from('tampered'));
  assert.equal((await request('alice','/uploads/'+id+'/complete','POST',{})).status,503);
  assert.deepEqual((await (await request('outsider')).json()).videos,[]);
  time+=86400001;assert.equal((await request('alice','/uploads/'+id)).status,404);
 }finally{await request('alice','/'+id,'DELETE');}
 const invalid=await upload('alice',Buffer.alloc(64));try{assert.equal((await request('alice','/uploads/'+invalid+'/complete','POST',{})).status,400);}finally{await request('alice','/'+invalid,'DELETE');}
});

if(process.env.ONEWAY_REAL_VIDEO_FIXTURE) test('real thirty-minute MP4 completes the private upload and playback rehearsal',async()=>{
 const {readFileSync}=await import('node:fs');const data=readFileSync(process.env.ONEWAY_REAL_VIDEO_FIXTURE!);
 assert.equal((await inspectVideo(data.length,async(o,n)=>data.subarray(o,o+n))).duration,VIDEO_MAX_SECONDS);
 const id=await upload('alice',data);try{
  assert.equal((await request('alice','/uploads/'+id+'/complete','POST',{})).status,200);
  const response=await request('alice','/uploads/'+id+'/publish','POST',{caption:'Disposable 30-minute fixture',visibility:'onlyMe',kind:'story'});assert.equal(response.status,201);assert.equal((await response.json()).duration,1800);
  assert.equal((await request('bob','/'+id+'/media')).status,404);
  const range=await request('alice','/'+id+'/media','GET',undefined,{Range:'bytes=0-1023'});assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),data.subarray(0,1024));
  time+=86400001;assert.equal((await request('alice','/'+id+'/media')).status,404);
 }finally{await request('alice','/'+id,'DELETE');}
 assert.equal((await request('alice','/uploads','POST',{id,byteCount:data.length})).status,409,'deleted IDs cannot be reused to replace old links');
});
