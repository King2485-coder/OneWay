import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomBytes,randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';
import {nativeAccountAuthentication} from '../src/middleware/nativeAccountAuth';
import {authMiddleware} from '../src/middleware/auth';
import {nativeE2EERouter} from '../src/routes/nativeE2EE';
import {nativeRequestSigningBytes} from '../src/services/security/NativeE2EERelay';
import {nativeAAD,nativeEnvelopeSigningBytes} from '../src/services/security/NativeEnvelope';
import {nativeDirectorySigningBytes} from '../src/services/security/NativeDeviceDirectory';
import {nativeCallSnapshot} from '../src/services/security/NativeMediaSessions';
import {CallRegistry} from '../src/services/CallRegistry';
import {encodeCanonicalCBOR,CborValue,decodeCanonicalCBOR} from '../src/services/security/DeterministicCBOR';
const directory=mkdtempSync(join(tmpdir(),'oneway-native-media-')),url='file:'+join(directory,'test.db');
const db=new PrismaClient({datasources:{db:{url}}}),registry=new CallRegistry(),secret=randomBytes(48).toString('hex'),audience='native-media-test:'+randomUUID();
const actor=()=>({id:randomUUID(),device:randomUUID(),root:generateKeyPairSync('ed25519'),signing:generateKeyPairSync('ed25519'),curve:randomBytes(32)});
const alice=actor(),bob=actor(),outsider=actor();
const aliceOther={...actor(),id:alice.id,root:alice.root},bobOther={...actor(),id:bob.id,root:bob.root};
const chirps=new Map<string,import('../src/services/security/NativeMediaSessions').NativeMediaSession>();
const raw=(key:ReturnType<typeof generateKeyPairSync>['publicKey'])=>key.export({type:'spki',format:'der'}).subarray(-32) as Buffer;
const bytes=(id:string)=>Buffer.from(id.replace(/-/g,''),'hex');
let server:ReturnType<express.Express['listen']>,base='',callId='',attempt1=randomUUID(),attempt2=randomUUID(),firstContext='';
async function request(a:ReturnType<typeof actor>,method:string,path:string,body?:unknown,payload=Buffer.alloc(0),signed=true){
 const proof={deviceId:a.device,nonce:randomBytes(16).toString('hex'),timestamp:Date.now()};
 const headers={'Content-Type':'application/json',Authorization:'Bearer '+jwt.sign({},secret,{subject:a.id,expiresIn:3600}),...(signed?{
  'x-oneway-device-id':a.device,'x-oneway-request-time':String(proof.timestamp),'x-oneway-request-nonce':proof.nonce,
  'x-oneway-device-signature':sign(null,nativeRequestSigningBytes(audience,a.id,proof,method,'/api/native-e2ee'+path,payload),a.signing.privateKey).toString('base64')}:{} )};
 return fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
}
const claim=(a:ReturnType<typeof actor>)=>request(a,'POST',`/media/call/${callId}/endpoint`,{version:1},encodeCanonicalCBOR(new Map<number,CborValue>([[1,1]])));
const state=()=>request(alice,'GET',`/media/call/${callId}`);
const begin=(a:ReturnType<typeof actor>,attempt:string)=>request(a,'POST',`/media/call/${callId}/epochs`,{attemptId:attempt},encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(attempt)]])));
const rotate=(generation:number)=>request(bob,'POST',`/media/call/${callId}/rotate`,{generation},encodeCanonicalCBOR(new Map<number,CborValue>([[1,generation]])));
before(async()=>{
 writeFileSync(join(directory,'test.db'),'');
 const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate'],{env:{...process.env,DATABASE_URL:url},encoding:'utf8'});assert.equal(setup.status,0,setup.stderr);
 process.env.NODE_ENV='test';process.env.JWT_SECRET=secret;global.__prisma=db;
 const app=express();app.use(express.json());app.use('/api/native-e2ee',nativeE2EERouter({db,audience,enabled:()=>true,authenticate:nativeAccountAuthentication(authMiddleware),mediaSession:async(purpose,id)=>purpose==='call'?nativeCallSnapshot(registry,id):chirps.get(id)||null}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address() as any).port+'/api/native-e2ee';
 for(const a of [alice,bob,outsider]){
  await db.user.create({data:{id:a.id,displayName:'Synthetic native media test'}});
  await db.socialProfile.create({data:{userId:a.id,handle:'native_'+a.id,displayName:'Synthetic native media test'}});
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,a.id],[3,raw(a.root.publicKey)],[4,1],[5,Buffer.alloc(32)],[6,[new Map<number,CborValue>([[1,bytes(a.device)],[2,a.curve],[3,raw(a.signing.publicKey)],[4,0]])]]]));
  const response=await request(a,'PUT','/directory',{payload:payload.toString('base64'),signature:sign(null,nativeDirectorySigningBytes(payload),a.root.privateKey).toString('base64')},Buffer.alloc(0),false);assert.equal(response.status,200,await response.text());
 }
 callId=registry.createCall({callerId:alice.id,calleeId:bob.id,hasVideo:true,turnEnabled:true}).callId;
});
after(async()=>{registry.removeCall(callId);if(server){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}await db.$disconnect();delete global.__prisma;rmSync(directory,{recursive:true,force:true});});
test('media requires the actual accepted call, device proof and reciprocal contact approval',async()=>{
 assert.equal((await request(alice,'GET',`/media/call/${callId}`,undefined,Buffer.alloc(0),false)).status,400);
 assert.equal((await begin(alice,attempt1)).status,409);assert.equal(await db.nativeE2EEMediaEpoch.count(),0);
 registry.updateStatus(callId,'accepted');
 assert.equal((await begin(alice,attempt1)).status,403);assert.equal(await db.nativeE2EEMediaEpoch.count(),0);
 await db.oneWayContact.createMany({data:[{userId:alice.id,contactUserId:bob.id,status:'connected'},{userId:bob.id,contactUserId:alice.id,status:'connected'}]});
 assert.equal((await request(outsider,'GET',`/media/call/${callId}`)).status,404);
});
test('both phones must explicitly select themselves after call acceptance',async()=>{
 assert.equal((await begin(alice,attempt1)).status,409);
 assert.equal((await claim(alice)).status,200);
 assert.equal((await begin(alice,attempt1)).status,409);
 assert.equal((await claim(bob)).status,200);
 assert.equal((await claim(alice)).status,200);
 assert.equal(await db.nativeE2EEMediaEndpoint.count(),2);
});
test('caller creates a context-bound epoch in a separate control channel without changing chat retention',async()=>{
 const chat=await db.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:60,participants:{create:[{userId:alice.id},{userId:bob.id}]}}});
 const response=await begin(alice,attempt1);assert.equal(response.status,200,await response.clone().text());
 const body=await response.json();firstContext=body.context;
 const context=decodeCanonicalCBOR(Buffer.from(body.context,'base64')) as Map<number,CborValue>;
 assert.equal(context.get(1),'OneWay.NativeCallContext.2');assert.deepEqual(context.get(2),bytes(callId));assert.equal(context.get(3),'ow-call-'+callId);assert.equal(context.get(9),'call');
 assert.equal(body.initiator,alice.id);assert.equal(body.directories.length,2);assert.equal(body.rotationRequested,false);
 const control=await db.conversation.findUniqueOrThrow({where:{id:body.conversationId}});assert.equal(control.type,'native_control');assert.equal(control.nativeE2EERequired,true);
 const unchanged=await db.conversation.findUniqueOrThrow({where:{id:chat.id}});assert.equal(unchanged.expirationMode,'after_read');assert.equal(unchanged.expirationDurationSeconds,60);assert.equal(unchanged.nativeE2EERequired,false);
 assert.equal(await db.message.count(),0);
});
test('epoch creation is idempotent; callee and superseded requests cannot replace the current epoch',async()=>{
 const retry=await begin(alice,attempt1);assert.equal(retry.status,200);assert.equal((await retry.json()).context,firstContext);assert.equal(await db.nativeE2EEMediaEpoch.count(),1);
 assert.equal((await begin(bob,randomUUID())).status,403);
 const next=await begin(alice,attempt2);assert.equal(next.status,200);assert.notEqual((await next.json()).context,firstContext);
 assert.equal((await begin(alice,attempt1)).status,409);assert.equal(await db.nativeE2EEMediaEpoch.count(),2);
});
test('stale reconnect hints cannot invalidate a newer key generation',async()=>{
 assert.equal((await rotate(1)).status,200);assert.equal((await (await state()).json()).rotationRequested,false);
 assert.equal((await rotate(2)).status,200);assert.equal((await (await state()).json()).rotationRequested,true);
 const fresh=await begin(alice,randomUUID());assert.equal(fresh.status,200);assert.equal((await fresh.json()).rotationRequested,false);
 assert.equal((await rotate(2)).status,200);assert.equal((await (await state()).json()).rotationRequested,false);
});
async function publishDevices(a:ReturnType<typeof actor>,devices:(ReturnType<typeof actor>&{revoked?:boolean})[]){
 const previous=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:a.id}});
 const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,a.id],[3,raw(a.root.publicKey)],[4,previous.revision+1],[5,Buffer.from(previous.digest)],
  [6,[...devices].sort((a,b)=>Buffer.compare(bytes(a.device),bytes(b.device))).map(d=>new Map<number,CborValue>([[1,bytes(d.device)],[2,d.curve],[3,raw(d.signing.publicKey)],[4,d.revoked?1:0]]))]]));
 const signature=sign(null,nativeDirectorySigningBytes(payload),a.root.privateKey);
 const response=await request(a,'PUT','/directory',{payload:payload.toString('base64'),signature:signature.toString('base64')},encodeCanonicalCBOR(new Map<number,CborValue>([[1,payload],[2,signature]])));
 assert.equal(response.status,200,await response.text());
}
async function controlWire(a:ReturnType<typeof actor>,b:ReturnType<typeof actor>,conversation:string){
 const own=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:a.id}}),peer=await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:b.id}});
 const metadata=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,own.revision],[3,peer.revision],[4,Buffer.alloc(16)]]));
 const header=new Map<number,CborValue>([[1,1],[2,1],[3,bytes(randomUUID())],[4,bytes(conversation)],[5,a.id],[6,bytes(a.device)],
  [7,new Map<number,CborValue>([[1,1],[2,b.id],[3,bytes(b.device)]])],[8,4],[9,Date.now()],[10,randomBytes(16)],[11,metadata],[12,randomBytes(64)],[13,[]]]);
 header.set(14,createHash('sha256').update(nativeAAD(header)).digest());header.set(15,sign(null,nativeEnvelopeSigningBytes(header),a.signing.privateKey));return encodeCanonicalCBOR(header);
}
async function mediaEnqueue(a:ReturnType<typeof actor>,context:string,wire:Buffer){
 const ctx=Buffer.from(context,'base64');return request(a,'POST',`/media/call/${callId}/envelopes`,{context,envelopes:[wire.toString('base64')]},encodeCanonicalCBOR(new Map<number,CborValue>([[1,ctx],[2,[wire]]])));
}
test('additional linked phones cannot claim the selected endpoints or receive their media controls',async()=>{
 await publishDevices(alice,[alice,aliceOther]);await publishDevices(bob,[bob,bobOther]);
 assert.equal((await claim(aliceOther)).status,409);assert.equal((await claim(bobOther)).status,409);
 assert.equal((await request(aliceOther,'GET',`/media/call/${callId}`)).status,403);
 const response=await begin(alice,randomUUID());assert.equal(response.status,200,await response.clone().text());const body=await response.json();
 const fields=decodeCanonicalCBOR(Buffer.from(body.context,'base64')) as Map<number,CborValue>;
 assert.deepEqual(new Set((fields.get(8) as Buffer[][]).map(p=>p[0].toString('hex'))),new Set([bytes(alice.device).toString('hex'),bytes(bob.device).toString('hex')]));
 const wire=await controlWire(alice,bob,body.conversationId);
 assert.equal((await request(alice,'POST','/envelopes',{envelopes:[wire.toString('base64')]},encodeCanonicalCBOR([wire]))).status,409);
 const accepted=await mediaEnqueue(alice,body.context,wire);assert.equal(accepted.status,201,await accepted.clone().text());
 assert.equal((await mediaEnqueue(alice,body.context,wire)).status,200);
 assert.equal(await db.nativeE2EEEnvelope.count(),1);
 assert.equal(await db.nativeE2EEEnvelope.count({where:{recipientDeviceId:{in:[aliceOther.device,bobOther.device]}}}),0);
 assert.equal((await mediaEnqueue(alice,body.context,await controlWire(alice,bobOther,body.conversationId))).status,409);
 assert.equal((await mediaEnqueue(aliceOther,body.context,await controlWire(aliceOther,bob,body.conversationId))).status,403);
 assert.equal((await mediaEnqueue(alice,firstContext,wire)).status,409);
 await publishDevices(bob,[{...bob,revoked:true},bobOther]);
 assert.equal((await state()).status,403);assert.equal((await claim(bobOther)).status,409);
 assert.equal((await mediaEnqueue(alice,body.context,wire)).status,403);
});
test('ended calls and blocked relationships cannot renew existing media permissions',async()=>{
 const block=await db.socialBlock.create({data:{blockerId:bob.id,blockedId:alice.id}});
 assert.equal((await state()).status,403);assert.equal((await begin(alice,randomUUID())).status,403);
 await db.socialBlock.delete({where:{blockerId_blockedId:{blockerId:block.blockerId,blockedId:block.blockedId}}});
 registry.updateStatus(callId,'ended');assert.equal((await state()).status,409);assert.equal((await begin(alice,randomUUID())).status,409);
});

test('Chirp selects one active endpoint per owner and rejects pending or ended sessions',async()=>{
 const id=randomUUID();chirps.set(id,{id,purpose:'chirp',roomName:'ow-chirp-'+id,initiator:alice.id,participants:[alice.id,bob.id],accepted:false,active:true,expiresAt:Date.now()+3600000});
 const choose=(a:ReturnType<typeof actor>)=>request(a,'POST',`/media/chirp/${id}/endpoint`,{version:1},encodeCanonicalCBOR(new Map<number,CborValue>([[1,1]])));
 assert.equal((await choose(alice)).status,409);chirps.get(id)!.accepted=true;
 assert.equal((await choose(alice)).status,200);assert.equal((await choose(bobOther)).status,200);
 assert.equal((await choose(aliceOther)).status,409);
 const attempt=randomUUID(),epoch=await request(alice,'POST',`/media/chirp/${id}/epochs`,{attemptId:attempt},encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(attempt)]])));
 assert.equal(epoch.status,200,await epoch.clone().text());const body=await epoch.json();
 const fields=decodeCanonicalCBOR(Buffer.from(body.context,'base64')) as Map<number,CborValue>;assert.equal(fields.get(9),'chirp');
 assert.deepEqual(new Set((fields.get(8) as Buffer[][]).map(p=>p[0].toString('hex'))),new Set([bytes(alice.device).toString('hex'),bytes(bobOther.device).toString('hex')]));
 chirps.get(id)!.active=false;assert.equal((await request(alice,'GET',`/media/chirp/${id}`)).status,409);
});
