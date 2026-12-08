import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomBytes,randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import {PrismaClient} from '@prisma/client';
import type {NativeAccountTestAdmission} from '../src/services/security/NativeAccountTestAdmission';
import {nativeE2EERouter,nativePrekeysRequestPayload,nativeE2EERehearsalAllowed} from '../src/routes/nativeE2EE';
import {NativeE2EERelay,nativeRequestSigningBytes,nativePrekeySigningBytes,NativePrekeyBundle,NATIVE_BOOTSTRAP_SUITE} from '../src/services/security/NativeE2EERelay';
import {nativeDirectorySigningBytes,parseNativeDirectory} from '../src/services/security/NativeDeviceDirectory';
import {nativeAAD,nativeEnvelopeSigningBytes,nativeUUID,parseNativeEnvelope} from '../src/services/security/NativeEnvelope';
import {encodeCanonicalCBOR,CborValue} from '../src/services/security/DeterministicCBOR';
import {installNativeE2EEConstraints} from '../src/services/security/NativeE2EEConstraints';

// A disposable router profile; not production authorization or real Olm ciphertext.
const productionProfile=process.env.ONEWAY_TEST_NATIVE_PRODUCTION_ROUTE==='1';
const directory=mkdtempSync(join(tmpdir(),'oneway-native-relay-')),database='file:'+join(directory,'test.db');
const db=new PrismaClient({datasources:{db:{url:database}}}),audience=productionProfile?'urn:oneway:native:production:v1':'urn:oneway:rehearsal:'+randomUUID();
const bytes=(id:string)=>Buffer.from(id.replace(/-/g,''),'hex'),b64=(value:Uint8Array)=>Buffer.from(value).toString('base64');
const rawKey=(key:ReturnType<typeof generateKeyPairSync>['publicKey'])=>key.export({type:'spki',format:'der'}).subarray(-32) as Buffer;
const actor=(owner:string)=>({owner,id:randomUUID(),keys:generateKeyPairSync('ed25519'),curve:rawKey(generateKeyPairSync('x25519').publicKey),revoked:false});
const alice=actor('alice'),aliceOther=actor('alice'),bob=actor('bob'),bobOther=actor('bob'),outsider=actor('outsider');
type Actor=typeof alice;
const actors=[alice,aliceOther,bob,bobOther,outsider];
const owners=new Map(['alice','bob','outsider'].map(owner=>[owner,{keys:generateKeyPairSync('ed25519'),directory:null as ReturnType<typeof parseNativeDirectory>|null}]));
let server:ReturnType<express.Express['listen']>,base='',enabled=true,now=Date.now(),conversationId='';
let accountTest:NativeAccountTestAdmission|null=null;
const notifications:{userId:string;conversationId:string;messageId:string}[]=[];
function rootDocument(owner:string,devices=actors.filter(a=>a.owner===owner),key=owners.get(owner)!.keys){
  const previous=owners.get(owner)!.directory;
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,owner],[3,rawKey(key.publicKey)],[4,(previous?.revision||0)+1],[5,previous?.digest||Buffer.alloc(32)],
    [6,[...devices].sort((a,b)=>Buffer.compare(bytes(a.id),bytes(b.id))).map(d=>new Map<number,CborValue>([[1,bytes(d.id)],[2,d.curve],[3,rawKey(d.keys.publicKey)],[4,d.revoked?1:0]]))]]));
  const signature=sign(null,nativeDirectorySigningBytes(payload),key.privateKey);
  return{payload,signature};
}
async function request(owner:string,method:string,path:string,body?:unknown,headers:Record<string,string>={}){
  return fetch(base+path,{method,headers:{'Content-Type':'application/json',...(owner?{'x-test-user':owner}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
}
function proof(a:Actor,method:string,path:string,payload:Buffer,timestamp=now){
  const proof={deviceId:a.id,nonce:randomBytes(16).toString('hex'),timestamp};
  return{'x-oneway-device-id':a.id,'x-oneway-request-nonce':proof.nonce,'x-oneway-request-time':String(timestamp),
    'x-oneway-device-signature':b64(sign(null,nativeRequestSigningBytes(audience,a.owner,proof,method,'/native'+path,payload),a.keys.privateKey))};
}
const signed=(a:Actor,method:string,path:string,payload:Buffer,body?:unknown)=>request(a.owner,method,path,body,proof(a,method,path,payload));
async function publishRoot(owner:string,devices?:Actor[]){
  const previous=owners.get(owner)!.directory,value=rootDocument(owner,devices),body={payload:b64(value.payload),signature:b64(value.signature)};
  const issuer=previous?[...actors,...(devices||[])].find(a=>a.owner===owner&&previous.devices.some(d=>nativeUUID(d.id)===a.id&&!d.revoked)):undefined;
  assert.ok(!previous||issuer,'An existing active device must authorize a directory mutation');
  const response=issuer?await signed(issuer,'PUT','/directory',encodeCanonicalCBOR(new Map<number,CborValue>([[1,value.payload],[2,value.signature]])),body):await request(owner,'PUT','/directory',body);
  assert.equal(response.status,200,await response.clone().text());owners.get(owner)!.directory=parseNativeDirectory(value.payload,value.signature);
}
function bundle(a:Actor):NativePrekeyBundle{
  const publicKey=rawKey(generateKeyPairSync('x25519').publicKey),suite=NATIVE_BOOTSTRAP_SUITE;
  const signature=sign(null,Buffer.from(JSON.stringify(['OneWay.Native.PublicBootstrap.1',suite,b64(a.curve).replace(/=+$/,''),b64(rawKey(a.keys.publicKey)).replace(/=+$/,''),b64(publicKey).replace(/=+$/,'')])),a.keys.privateKey);
  const result={publicKey,signature,bindingSignature:Buffer.alloc(0),directoryRevision:owners.get(a.owner)!.directory!.revision,suite,expiresAt:now+86400000};
  result.bindingSignature=sign(null,nativePrekeySigningBytes(a.owner,a.id,a.curve,rawKey(a.keys.publicKey),result),a.keys.privateKey);return result;
}
const bundleBody=(bundles:NativePrekeyBundle[])=>({bundles:bundles.map(b=>({...b,publicKey:b64(b.publicKey),signature:b64(b.signature),bindingSignature:b64(b.bindingSignature)}))});
function envelope(sender:Actor,recipient:Actor,messageId:string,type=1,ciphertext=randomBytes(64),contentType=1,conversation=conversationId,locators:Buffer[]=[],bootstrapClaim?:string){
  // Opaque relay fixture only: random bytes are not represented as valid Olm
  // ciphertext. Real encryption/decryption is exercised by the iOS suite.
  const metadata=encodeCanonicalCBOR(new Map<number,CborValue>([[1,type],[2,owners.get(sender.owner)!.directory!.revision],[3,owners.get(recipient.owner)!.directory!.revision],[4,type===0?bytes(bootstrapClaim||messageId):Buffer.alloc(16)]]));
  const header=new Map<number,CborValue>([[1,1],[2,1],[3,bytes(messageId)],[4,bytes(conversation)],[5,sender.owner],[6,bytes(sender.id)],
    [7,new Map<number,CborValue>([[1,1],[2,recipient.owner],[3,bytes(recipient.id)]])],[8,contentType],[9,now],[10,randomBytes(16)],[11,metadata],[12,ciphertext],[13,locators]]);
  header.set(14,createHash('sha256').update(nativeAAD(header)).digest());
  header.set(15,sign(null,nativeEnvelopeSigningBytes(header),sender.keys.privateKey));return encodeCanonicalCBOR(header);
}
const enqueue=(a:Actor,wires:Buffer[])=>signed(a,'POST','/envelopes',encodeCanonicalCBOR(wires),{envelopes:wires.map(b64)});
const pending=(a:Actor)=>signed(a,'GET','/envelopes',Buffer.alloc(0));

before(async()=>{
  writeFileSync(join(directory,'test.db'),'');
  const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:{...process.env,DATABASE_URL:database},encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);await installNativeE2EEConstraints(db);
  for(const owner of owners.keys())await db.user.create({data:{id:owner,displayName:owner}});
  const conversation=await db.conversation.create({data:{type:'direct',participants:{create:[{userId:'alice'},{userId:'bob'}]}}});conversationId=conversation.id;
  const app=express();app.use(express.json({limit:'10mb'}));
  app.use('/native',nativeE2EERouter({db,audience,enabled:()=>!productionProfile&&enabled,production:()=>productionProfile&&enabled,accountTest:()=>accountTest,clock:()=>now,onQueued:async event=>{notifications.push(event);},
    authenticate:(req,res,next)=>{const user=req.get('x-test-user');if(!user||!owners.has(user)){res.status(401).end();return;}(req as any).userId=user;next();}}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as any).port+'/native';
  for(const owner of owners.keys())await publishRoot(owner);
  for(const actor of actors){
    assert.equal((await signed(actor,'POST','/capabilities',encodeCanonicalCBOR(new Map([[1,1]])),{attachmentVersion:1})).status,200);
    assert.equal((await signed(actor,'POST','/directory-history/capabilities',encodeCanonicalCBOR(new Map([[1,1]])),{version:1})).status,200);
  }
});
after(async()=>{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));await db.$disconnect();rmSync(directory,{recursive:true,force:true});});

test('production never enables rehearsal through an environment flag; authentication and strict public-only bodies are required',async()=>{
  const status=await (await request('','GET','/status')).json();assert.equal(status.stage,productionProfile?'production':'rehearsal');
  assert.equal(nativeE2EERehearsalAllowed({NODE_ENV:'production',ONEWAY_NATIVE_E2EE_REHEARSAL:'true',DATABASE_URL:database,ONEWAY_NATIVE_E2EE_AUDIENCE:audience}),false);
  assert.equal((await request('','GET','/directory')).status,401);
  assert.equal((await request('alice','PUT','/directory',{payload:'AAAA',signature:'AAAA',privateKey:'must-not-be-accepted'})).status,400);
  assert.equal((await signed(outsider,'GET','/directory/alice',Buffer.alloc(0))).status,404);
});
test('device proof is bound to owner, audience, method, path, payload, time and nonce',async()=>{
  const headers=proof(alice,'GET','/envelopes',Buffer.alloc(0));
  assert.equal((await request('alice','GET','/envelopes',undefined,headers)).status,200);
  assert.equal((await request('alice','GET','/envelopes',undefined,headers)).status,409);
  assert.equal((await request('alice','GET','/directory/bob',undefined,headers)).status,401);
  assert.equal((await request('bob','GET','/envelopes',undefined,proof(alice,'GET','/envelopes',Buffer.alloc(0)))).status,403);
  assert.equal((await request('alice','GET','/envelopes',undefined,proof(alice,'GET','/envelopes',Buffer.alloc(0),now-300001))).status,401);
  const nonce=randomBytes(16).toString('hex'),foreign={deviceId:alice.id,nonce,timestamp:now};
  const foreignAudience={'x-oneway-device-id':alice.id,'x-oneway-request-nonce':nonce,'x-oneway-request-time':String(now),
    'x-oneway-device-signature':b64(sign(null,nativeRequestSigningBytes('urn:wrong-audience',alice.owner,foreign,'GET','/native/envelopes',Buffer.alloc(0)),alice.keys.privateKey))};
  assert.equal((await request('alice','GET','/envelopes',undefined,foreignAudience)).status,401);
  assert.equal((await request('alice','GET','/envelopes',undefined,proof(alice,'POST','/envelopes',Buffer.alloc(0)))).status,401);
  assert.equal((await request('alice','GET','/envelopes',undefined,proof(alice,'GET','/envelopes',Buffer.from('changed-body')))).status,401);
});
test('native delivery preserves reciprocal contact approval and friendship blocks',async()=>{
  const payload=Buffer.alloc(0);
  assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,403);
  await db.oneWayContact.create({data:{userId:'alice',contactUserId:'bob',status:'connected'}});
  assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,403);
  await db.oneWayContact.create({data:{userId:'bob',contactUserId:'alice',status:'connected'}});
  assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,200);
  const block=await db.friendship.create({data:{requesterUserId:'alice',recipientUserId:'bob',pairKey:'alice:bob',status:'blocked'}});
  assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,403);
  await db.friendship.delete({where:{id:block.id}});
  await db.user.update({where:{id:'bob'},data:{accountStatus:'suspended'}});
  assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,403);
  assert.equal((await pending(bob)).status,403);
  await db.user.update({where:{id:'bob'},data:{accountStatus:'active'}});
  await db.user.update({where:{id:'bob'},data:{loginDisabledAt:new Date(now)}});
  try{
    assert.equal((await signed(alice,'GET',`/conversations/${conversationId}`,payload)).status,403);
    assert.equal((await pending(bob)).status,403);
  }finally{await db.user.update({where:{id:'bob'},data:{loginDisabledAt:null}});}
});
test('signed device-bound prekey inventory excludes already claimed keys',async()=>{
  const first=await signed(alice,'GET','/prekeys',Buffer.alloc(0));
  assert.equal(first.status,200);assert.deepEqual(await first.json(),{available:0,directoryRevision:1});
  assert.equal((await request('alice','GET','/prekeys')).status,400);
});
test('encryption upgrade preserves an existing disappearing-message policy',async()=>{
  const own=owners.get('alice')!.directory!.digest,peer=owners.get('bob')!.directory!.digest;
  await db.conversation.update({where:{id:conversationId},data:{expirationMode:'after_read',expirationDurationSeconds:60}});
  const response=await signed(alice,'POST',`/conversations/${conversationId}/require-encryption`,encodeCanonicalCBOR(new Map([[1,own],[2,peer]])),{ownDirectoryDigest:b64(own),peerDirectoryDigest:b64(peer)});
  assert.equal(response.status,409);assert.equal((await response.json()).error,'native_retention_not_supported');
  const saved=await db.conversation.findUniqueOrThrow({where:{id:conversationId}});
  assert.equal(saved.nativeE2EERequired,false);assert.equal(saved.expirationMode,'after_read');assert.equal(saved.expirationDurationSeconds,60);
  await db.conversation.update({where:{id:conversationId},data:{expirationMode:'off',expirationDurationSeconds:null}});
});
test('prekey expiration and directory binding are signed, and claims are single-use and idempotent',async()=>{
  for(const a of [aliceOther,bob,bobOther]){
    const bundles=[bundle(a),bundle(a)],payload=nativePrekeysRequestPayload(bundles);
    assert.equal((await signed(a,'POST','/prekeys',payload,bundleBody(bundles))).status,200);
    assert.equal((await signed(a,'POST','/prekeys',payload,bundleBody(bundles))).status,200);
    const changed=[{...bundles[0],expiresAt:now+2*86400000}];
    assert.equal((await signed(a,'POST','/prekeys',nativePrekeysRequestPayload(changed),bundleBody(changed))).status,400);
  }
  const id=randomUUID(),body={conversationId,recipientDeviceId:bob.id,messageId:id};
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(conversationId)],[2,bytes(bob.id)],[3,bytes(id)]]));
  const first=await signed(alice,'POST','/prekeys/claim',payload,body).then(r=>r.json());
  const retry=await signed(alice,'POST','/prekeys/claim',payload,body).then(r=>r.json());
  assert.equal(first.id,retry.id);assert.ok(first.id);
  assert.equal(await db.nativeE2EEPrekeyClaim.count({where:{senderDeviceId:alice.id,messageId:id}}),1);
  const another=randomUUID(),anotherBody={...body,messageId:another};
  const anotherPayload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(conversationId)],[2,bytes(bob.id)],[3,bytes(another)]]));
  const next=await signed(alice,'POST','/prekeys/claim',anotherPayload,anotherBody).then(r=>r.json());
  assert.ok(next.id);assert.notEqual(next.id,first.id);
  const inventory=await signed(bob,'GET','/prekeys',Buffer.alloc(0));assert.equal(inventory.status,200);assert.equal((await inventory.json()).available,0);
  const other=await db.conversation.create({data:{type:'direct',participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const crossPayload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(other.id)],[2,bytes(bob.id)],[3,bytes(id)]]));
  assert.equal((await signed(alice,'POST','/prekeys/claim',crossPayload,{...body,conversationId:other.id})).status,409);
});
test('encrypted mode is permanent; atomic fan-out includes peer devices and the sender’s other devices',async()=>{
  const own=owners.get('alice')!.directory!.digest,peer=owners.get('bob')!.directory!.digest;
  assert.equal((await signed(alice,'POST',`/conversations/${conversationId}/require-encryption`,encodeCanonicalCBOR(new Map([[1,own],[2,peer]])),{ownDirectoryDigest:b64(own),peerDirectoryDigest:b64(peer)})).status,200);
  await assert.rejects(db.conversation.update({where:{id:conversationId},data:{nativeE2EERequired:false}}));
  await assert.rejects(db.message.create({data:{conversationId,senderId:'alice',ciphertext:'forbidden-legacy'}}));
  const id=randomUUID(),wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id));
  assert.equal((await enqueue(alice,wires.slice(1))).status,409);
  const first=await enqueue(alice,wires);assert.equal(first.status,201,await first.clone().text());assert.equal((await first.json()).accepted,3);
  const retry=await enqueue(alice,wires);assert.equal(retry.status,200);assert.equal((await retry.json()).retry,true);
  assert.equal(await db.nativeE2EEEnvelope.count(),3);assert.equal(notifications.length,1);assert.equal(notifications[0].userId,'bob');
  for(const target of [aliceOther,bob,bobOther]){const response=await pending(target);assert.equal(response.status,200);assert.equal((await response.json()).envelopes.length,1);}
  assert.equal((await pending(outsider).then(r=>r.json())).envelopes.length,0);
  const altered=Buffer.from(wires[0]);altered[altered.length-1]^=1;
  assert.equal((await enqueue(alice,[altered,...wires.slice(1)])).status,409);
});
test('invalid device signatures cannot enter the queue and acknowledgements cannot affect another device',async()=>{
  const id=randomUUID(),wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id));
  wires[1][wires[1].length-1]^=1;
  assert.equal((await enqueue(alice,wires)).status,400);
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:id}}),0);
  const row=await db.nativeE2EEEnvelope.findFirstOrThrow({where:{recipientDeviceId:bob.id}});
  const body={messageIds:[row.messageId]},payload=encodeCanonicalCBOR([bytes(row.messageId)]);
  assert.equal((await signed(outsider,'POST','/acknowledgements',payload,body)).status,404);
  assert.equal((await signed(bob,'POST','/acknowledgements',payload,body)).status,200);
  assert.equal((await pending(bob).then(r=>r.json())).envelopes.length,0);
  assert.equal((await pending(bobOther).then(r=>r.json())).envelopes.length,1);
});
test('retained text requires signed capability consent, preserves the default timer and clears delivered ciphertext',async()=>{
  const direct=await db.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:86400,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const own=owners.get('alice')!.directory!.digest,peer=owners.get('bob')!.directory!.digest;
  const path=`/conversations/${direct.id}/require-encryption`,body={ownDirectoryDigest:b64(own),peerDirectoryDigest:b64(peer),retentionVersion:1};
  assert.equal((await signed(alice,'POST',path,encodeCanonicalCBOR(new Map([[1,own],[2,peer]])),body)).status,401);
  const proofPayload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,own],[2,peer],[3,1]]));
  assert.equal((await signed(alice,'POST',path,proofPayload,body)).status,200);
  const policy=(await signed(alice,'GET',`/conversations/${direct.id}`,Buffer.alloc(0)).then(r=>r.json()));
  assert.equal(policy.expirationMode,'after_read');assert.equal(policy.expirationDurationSeconds,86400);
  const create=(id:string,kind:number)=>[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id,1,randomBytes(64),kind,direct.id));
  assert.equal((await enqueue(alice,create(randomUUID(),1))).status,409);
  assert.equal((await enqueue(alice,create(randomUUID(),5))).status,403);
  const id=randomUUID(),wires=create(id,6),noticeCount=notifications.length;
  assert.equal((await enqueue(alice,wires)).status,201);assert.equal(notifications.length,noticeCount+1);
  const ack=await signed(bob,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(id)]),{messageIds:[id]});assert.equal(ack.status,200);
  const row=await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bob.id,messageId:id}}});
  assert.equal(row.wire.length,0);assert.equal(row.wireDigest.length,32);assert.ok(row.acknowledgedAt);
  // Digest-based idempotence survives payload cleanup without repopulating it.
  assert.equal((await enqueue(alice,wires)).status,200);
  assert.equal((await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bob.id,messageId:id}}})).wire.length,0);
  const notices=notifications.length;
  assert.equal((await enqueue(alice,create(randomUUID(),3))).status,201);assert.equal(notifications.length,notices);
});
test('signed inbox pages advance past blocked senders without acknowledging them and isolate media',async()=>{
  for(const [userId,contactUserId]of [['outsider','bob'],['bob','outsider']])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
  const blockedConversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:'outsider'},{userId:'bob'}]}}});
  const blockedIDs:string[]=[];
  for(let index=0;index<26;index++){
    const id='00000000-0000-4000-8000-'+String(index+1).padStart(12,'0');blockedIDs.push(id);
    assert.equal((await enqueue(outsider,[bob,bobOther].map(target=>envelope(outsider,target,id,1,randomBytes(64),6,blockedConversation.id)))).status,201);
  }
  await db.friendship.create({data:{requesterUserId:'outsider',recipientUserId:'bob',pairKey:'bob:outsider',status:'blocked'}});
  const good='ffffffff-ffff-4fff-bfff-ffffffffffff';
  assert.equal((await enqueue(alice,[aliceOther,bob,bobOther].map(target=>envelope(alice,target,good,1,randomBytes(64),6)))).status,201);
  const control=await db.conversation.create({data:{type:'native_control',nativeE2EERequired:true,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const mediaId=randomUUID(),mediaWire=envelope(alice,bob,mediaId,1,randomBytes(64),4,control.id);
  assert.equal((await enqueue(alice,[mediaWire])).status,409);
  // Seed opaque media solely to test inbox-lane pagination. Media endpoint and
  // enqueue authorization are exercised through real routes in native-media-session.
  const packet=parseNativeEnvelope(mediaWire);
  await db.nativeE2EEEnvelope.create({data:{recipientDeviceId:bob.id,messageId:mediaId,senderDeviceId:alice.id,replayId:packet.replayId,
    conversationId:control.id,senderRevision:packet.senderRevision,recipientRevision:packet.recipientRevision,wire:mediaWire,wireDigest:packet.wireDigest,createdAt:new Date(now)}});
  const page=(a:Actor,lane:'text'|'media',after?:string)=>{
    const fields=new Map<number,CborValue>([[1,lane==='text'?1:2]]);if(after)fields.set(2,bytes(after));
    return signed(a,'POST','/inbox-page',encodeCanonicalCBOR(fields),{lane,...(after?{after}:{})});
  };
  let after:string|undefined,found=false;
  for(let index=0;index<5;index++){
    const response=await page(bob,'text',after);assert.equal(response.status,200);const body=await response.json();
    assert.ok(body.entries.length<=25);assert.ok(body.entries.every((entry:any)=>!blockedIDs.includes(entry.messageId)&&entry.messageId!==mediaId));
    if(body.entries.some((entry:any)=>entry.messageId===good))found=true;
    if(!body.next)break;assert.notEqual(body.next,after);after=body.next;
  }
  assert.equal(found,true);
  const preserved=await db.nativeE2EEEnvelope.findMany({where:{recipientDeviceId:bob.id,messageId:{in:blockedIDs}}});
  assert.equal(preserved.length,26);assert.ok(preserved.every(row=>row.acknowledgedAt===null&&row.wire.length>0));
  const media=await page(bob,'media');assert.equal(media.status,200);assert.deepEqual((await media.json()).entries.map((entry:any)=>entry.messageId),[mediaId]);
  assert.equal((await page(outsider,'text',good)).status,404);
  assert.equal((await page(bob,'media',good)).status,404);
  assert.equal((await signed(bob,'POST','/inbox-page',encodeCanonicalCBOR(new Map<number,CborValue>([[1,1]])),{lane:'media'})).status,401);
  const ack=await signed(bob,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(good)]),{messageIds:[good]});assert.equal(ack.status,200);
  assert.equal((await page(bob,'text',good)).status,200); // Cursor survives payload cleanup.
});
const retentionPayload=(version:number,seconds:number|null)=>encodeCanonicalCBOR(new Map<number,CborValue>([[1,version],[2,seconds===null?[]:[seconds]]]));
const setRetention=(actor:Actor,id:string,version:number,seconds:number|null)=>signed(actor,'POST',`/conversations/${id}/retention`,retentionPayload(version,seconds),{version,seconds});
test('signed native timer settings preserve sharing flags, old history and permanent encryption',async()=>{
  const conversation=await db.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:86400,allowCopying:false,allowForwarding:true,allowSavingAttachments:false,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const old=await db.message.create({data:{conversationId:conversation.id,senderId:'alice',ciphertext:'isolated-legacy-fixture',expirationMode:'after_read',expirationDurationSeconds:86400,expiresAt:new Date(now+86400000)}});
  await db.conversation.update({where:{id:conversation.id},data:{nativeE2EERequired:true}});
  assert.equal((await request('','GET','/status').then(r=>r.json())).retentionSettingsVersion,1);
  for(const [version,seconds] of [[1,30],[2,null],[3,0],[4,30*86400]] as const){
    const response=await setRetention(alice,conversation.id,version,seconds);
    assert.equal(response.status,200,await response.clone().text());assert.deepEqual(await response.json(),{version:version+1,seconds});
    const saved=await db.conversation.findUniqueOrThrow({where:{id:conversation.id}});
    assert.equal(saved.nativeE2EERequired,true);assert.equal(saved.allowCopying,false);assert.equal(saved.allowForwarding,true);assert.equal(saved.allowSavingAttachments,false);
    assert.equal(saved.privacySettingsVersion,version+1);assert.equal(saved.expirationMode,seconds===null?'off':'after_read');assert.equal(saved.expirationDurationSeconds,seconds);
    assert.deepEqual(await db.message.findUniqueOrThrow({where:{id:old.id}}),old);
  }
  assert.equal(await db.message.count({where:{conversationId:conversation.id}}),1); // No plaintext system notice.
  const stale=await setRetention(bob,conversation.id,1,null);assert.equal(stale.status,409);assert.equal((await stale.json()).error,'native_retention_changed');
  const state=await signed(bob,'GET',`/conversations/${conversation.id}`,Buffer.alloc(0)).then(r=>r.json());assert.equal(state.privacySettingsVersion,5);
});
test('native timer requests bind version, duration and conversation and keep contact/device gates',async()=>{
  const make=(type='direct',required=true)=>db.conversation.create({data:{type,nativeE2EERequired:required,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const target=await make(),other=await make(),control=await make('native_control'),legacy=await make('direct',false);
  const path=`/conversations/${target.id}/retention`,payload=retentionPayload(1,60);
  assert.equal((await signed(alice,'POST',path,payload,{version:1,seconds:61})).status,401);
  assert.equal((await signed(alice,'POST',path,payload,{version:2,seconds:60})).status,401);
  assert.equal((await request('alice','POST',path,{version:1,seconds:60},proof(alice,'POST',`/conversations/${other.id}/retention`,payload))).status,401);
  for(const body of [{version:1,seconds:60,allowCopying:true},{version:1},{version:1,seconds:-1},{version:1,seconds:30*86400+1},{version:0,seconds:0},{version:2147483647,seconds:0},{version:true,seconds:0}])
    assert.equal((await signed(alice,'POST',path,payload,body)).status,400);
  assert.equal((await setRetention(outsider,target.id,1,60)).status,404);
  assert.equal((await request('','POST',path,{version:1,seconds:60})).status,401);
  assert.equal((await setRetention(alice,control.id,1,60)).status,409);
  assert.equal((await setRetention(alice,legacy.id,1,60)).status,409);
  const block=await db.friendship.create({data:{requesterUserId:'alice',recipientUserId:'bob',pairKey:'alice:bob',status:'blocked'}});
  assert.equal((await setRetention(alice,target.id,1,60)).status,403);
  await db.friendship.delete({where:{id:block.id}});
  assert.equal((await db.conversation.findUniqueOrThrow({where:{id:target.id}})).privacySettingsVersion,1);
});
test('concurrent timer settings accept one version and never overwrite the winning update',async()=>{
  const conversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
  const replies=await Promise.all([setRetention(alice,conversation.id,1,60),setRetention(bob,conversation.id,1,300)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  const winner=await replies.find(r=>r.status===200)!.json(),saved=await db.conversation.findUniqueOrThrow({where:{id:conversation.id}});
  assert.equal(saved.expirationDurationSeconds,winner.seconds);assert.equal(saved.privacySettingsVersion,2);
});
function attachmentBody(id=randomUUID(),messageId=randomUUID(),conversation=conversationId,ciphertext=randomBytes(128)){
  return{id,messageId,conversationId:conversation,byteCount:ciphertext.length,wireDigest:b64(createHash('sha256').update(ciphertext).digest()),ciphertext:b64(ciphertext)};
}
const attachmentPayload=(body:ReturnType<typeof attachmentBody>)=>encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(body.id)],[2,bytes(body.conversationId)],[3,bytes(body.messageId)],[4,body.byteCount],[5,Buffer.from(body.wireDigest,'base64')]]));
const upload=(actor:Actor,body:ReturnType<typeof attachmentBody>)=>signed(actor,'POST','/attachments',attachmentPayload(body),body);
const file=(actor:Actor,id:string)=>signed(actor,'GET','/attachments/'+id,Buffer.alloc(0));
test('attachment capabilities require signed active-device registration and every recipient version',async()=>{
  const body=attachmentBody();assert.equal((await upload(alice,body)).status,200);
  await db.nativeE2EEDeviceCapability.delete({where:{deviceId:bobOther.id}});
  const wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,body.messageId,1,randomBytes(64),2,conversationId,[bytes(body.id)]));
  const refused=await enqueue(alice,wires);assert.equal(refused.status,409);assert.equal((await refused.json()).error,'native_attachment_client_update_required');
  assert.equal((await request('bob','POST','/capabilities',{attachmentVersion:1})).status,400);
  assert.equal((await signed(bobOther,'POST','/capabilities',encodeCanonicalCBOR(new Map([[1,1]])),{attachmentVersion:1})).status,200);
  assert.equal((await enqueue(alice,wires)).status,201);
});
test('attachment ciphertext is device-bound and only cleared after every intended device confirms delivery',async()=>{
  const body=attachmentBody(),ciphertext=Buffer.from(body.ciphertext,'base64');
  assert.equal((await upload(alice,body)).status,200);assert.equal((await upload(alice,body)).status,200);
  assert.equal((await file(bob,body.id)).status,404); // Contact approval alone cannot fetch an unaddressed file.
  const wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,body.messageId,1,randomBytes(64),2,conversationId,[bytes(body.id)]));
  assert.equal((await enqueue(alice,wires)).status,201);
  const response=await file(bob,body.id);assert.equal(response.status,200);const downloaded=await response.json();
  assert.deepEqual(Buffer.from(downloaded.ciphertext,'base64'),ciphertext);assert.deepEqual(Object.keys(downloaded).sort(),['id','conversationId','messageId','senderDeviceId','byteCount','wireDigest','ciphertext'].sort());
  assert.equal((await file(outsider,body.id)).status,404);
  const ack=(actor:Actor)=>signed(actor,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(body.messageId)]),{messageIds:[body.messageId]});
  assert.equal((await ack(bob)).status,200);assert.equal((await file(bob,body.id)).status,404);assert.equal((await file(bobOther,body.id)).status,200);
  assert.equal((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:body.id}})).storedBytes,body.byteCount);
  assert.equal((await ack(bobOther)).status,200);assert.equal((await ack(aliceOther)).status,200);
  const cleared=await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:body.id}});assert.equal(cleared.storedBytes,0);assert.equal(cleared.ciphertext.length,0);assert.ok(cleared.clearedAt);
  assert.equal((await upload(alice,body).then(r=>r.json())).cleared,true);assert.equal((await enqueue(alice,wires)).status,200);
  assert.equal((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:body.id}})).ciphertext.length,0);
});
test('attachment upload proof binds immutable routing, size and digest and rejects plaintext metadata',async()=>{
  const body=attachmentBody();
  assert.equal((await signed(alice,'POST','/attachments',attachmentPayload(body),{...body,fileName:'must-stay-private',key:'must-never-be-uploaded'})).status,400);
  assert.equal((await signed(alice,'POST','/attachments',attachmentPayload(body),{...body,messageId:randomUUID()})).status,401);
  assert.equal((await signed(alice,'POST','/attachments',attachmentPayload(body),{...body,wireDigest:b64(randomBytes(32))})).status,401);
  assert.equal((await upload(alice,{...body,ciphertext:b64(randomBytes(body.byteCount))})).status,400);
  assert.equal((await upload(alice,{...body,byteCount:20*1024*1024+29})).status,400);
  assert.equal((await request('','POST','/attachments',body)).status,401);
  assert.equal((await upload(alice,body)).status,200);
  assert.equal((await upload(aliceOther,body)).status,409);
  assert.equal((await upload(alice,attachmentBody(body.id,body.messageId))).status,409);
  const unknown=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,randomUUID(),1,randomBytes(64),2,conversationId,[bytes(body.id)]));
  assert.equal((await enqueue(alice,unknown)).status,400); // Fanout IDs differ.
  const wrongMessage=randomUUID(),wrong=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,wrongMessage,1,randomBytes(64),2,conversationId,[bytes(body.id)]));
  assert.equal((await enqueue(alice,wrong)).status,409);
  const block=await db.friendship.create({data:{requesterUserId:'alice',recipientUserId:'bob',pairKey:'alice:bob',status:'blocked'}});
  assert.equal((await upload(alice,attachmentBody())).status,403);assert.equal((await file(alice,body.id)).status,403);
  await db.friendship.delete({where:{id:block.id}});
});
test('only unreferenced attachment uploads expire; accepted unread attachments survive the staging timeout',async()=>{
  const orphan=attachmentBody(),pending=attachmentBody();assert.equal((await upload(alice,orphan)).status,200);assert.equal((await upload(alice,pending)).status,200);
  const wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,pending.messageId,1,randomBytes(64),2,conversationId,[bytes(pending.id)]));assert.equal((await enqueue(alice,wires)).status,201);
  await db.nativeE2EEBlob.updateMany({where:{id:{in:[orphan.id,pending.id]}},data:{createdAt:new Date(now-2*86400000)}});
  assert.equal((await upload(alice,attachmentBody())).status,200);
  assert.equal(await db.nativeE2EEBlob.count({where:{id:orphan.id}}),0);
  assert.equal((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:pending.id}})).storedBytes,pending.byteCount);
  assert.equal((await file(bob,pending.id)).status,200);
});
test('attachment storage quota refuses additional content without evicting accepted unread files',async()=>{
  const owner=outsider,conversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:'outsider'},{userId:'alice'}]}}});
  await db.oneWayContact.create({data:{userId:'outsider',contactUserId:'alice',status:'connected'}});await db.oneWayContact.create({data:{userId:'alice',contactUserId:'outsider',status:'connected'}});
  // Real opaque data at the same per-file bound; no fictitious quota counters.
  const data=Buffer.alloc(5*1024*1024+28,7),digest=createHash('sha256').update(data).digest();
  for(let i=0;i<12;i++)await db.nativeE2EEBlob.create({data:{id:randomUUID(),messageId:randomUUID(),conversationId:conversation.id,senderDeviceId:owner.id,byteCount:data.length,storedBytes:data.length,wireDigest:digest,ciphertext:data,createdAt:new Date(now)}});
  const response=await upload(owner,attachmentBody(randomUUID(),randomUUID(),conversation.id,data));assert.equal(response.status,429);assert.equal((await response.json()).error,'native_attachment_quota');
  assert.equal(await db.nativeE2EEBlob.count({where:{senderDeviceId:owner.id}}),12);
});
test('unaccepted historical batches preserve exact bytes and require every current client capability',async()=>{
  const id=randomUUID(),otherId=randomUUID(),wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id,1,randomBytes(64),6));
  const other=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,otherId,1,randomBytes(64),6));
  const guardedId=randomUUID(),guarded=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,guardedId,1,randomBytes(64),6)),originalSender=owners.get('alice')!.directory!;
  await publishRoot('alice');await publishRoot('bob');
  const accepted=await enqueue(alice,wires);assert.equal(accepted.status,201,await accepted.clone().text());
  const rows=await db.nativeE2EEEnvelope.findMany({where:{messageId:id}});
  for(const wire of wires)assert.ok(rows.some(row=>Buffer.from(row.wire).equals(wire)));
  const archiveKey={userId_revision:{userId:'alice',revision:originalSender.revision}};
  await db.nativeE2EEDirectoryRevision.update({where:archiveKey,data:{signature:randomBytes(64)}});
  assert.equal((await enqueue(alice,guarded)).status,400);assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:guardedId}}),0);
  await db.nativeE2EEDirectoryRevision.update({where:archiveKey,data:{signature:originalSender.signature}});
  const actual=owners.get('alice')!.directory!,future=rootDocument('alice');owners.get('alice')!.directory=parseNativeDirectory(future.payload,future.signature);
  const futureId=randomUUID(),futureWires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,futureId,1,randomBytes(64),6));owners.get('alice')!.directory=actual;
  assert.equal((await enqueue(alice,futureWires)).status,409);assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:futureId}}),0);
  await db.nativeE2EEHistoryCapability.delete({where:{deviceId:bobOther.id}});
  const blocked=await enqueue(alice,other);assert.equal(blocked.status,409);assert.equal((await blocked.json()).error,'native_history_client_update_required');
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:otherId}}),0);
  const payload=encodeCanonicalCBOR(new Map([[1,1]]));
  assert.equal((await request('bob','POST','/directory-history/capabilities',{version:1})).status,400);
  assert.equal((await signed(bobOther,'POST','/directory-history/capabilities',payload,{version:1})).status,200);
  assert.equal((await enqueue(alice,other)).status,201);
  assert.equal((await enqueue(alice,wires)).status,200);
});
test('historical bootstrap retries keep the original claim revision and expiry requirements',async()=>{
  const targets=[aliceOther,bob,bobOther],message=randomUUID();
  for(const target of targets){
    const key=bundle(target);assert.equal((await signed(target,'POST','/prekeys',nativePrekeysRequestPayload([key]),bundleBody([key]))).status,200);
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(conversationId)],[2,bytes(target.id)],[3,bytes(message)]]));
    assert.equal((await signed(alice,'POST','/prekeys/claim',payload,{conversationId,recipientDeviceId:target.id,messageId:message})).status,200);
  }
  const oldBob=owners.get('bob')!.directory!,wires=targets.map(target=>envelope(alice,target,message,0,randomBytes(64),6));
  await publishRoot('bob');
  assert.equal((await enqueue(alice,wires)).status,201);
  const badId=randomUUID();
  for(const target of targets){
    const key=bundle(target);assert.equal((await signed(target,'POST','/prekeys',nativePrekeysRequestPayload([key]),bundleBody([key]))).status,200);
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(conversationId)],[2,bytes(target.id)],[3,bytes(badId)]]));
    assert.equal((await signed(alice,'POST','/prekeys/claim',payload,{conversationId,recipientDeviceId:target.id,messageId:badId})).status,200);
  }
  const currentBob=owners.get('bob')!.directory!;owners.get('bob')!.directory=oldBob;
  const mismatch=targets.map(target=>envelope(alice,target,badId,0,randomBytes(64),6));owners.get('bob')!.directory=currentBob;
  const refused=await enqueue(alice,mismatch);assert.equal(refused.status,409);assert.equal((await refused.json()).error,'prekey_claim_required');
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:badId}}),0);
  const expiredId=randomUUID();
  for(const target of targets){
    const key=bundle(target);assert.equal((await signed(target,'POST','/prekeys',nativePrekeysRequestPayload([key]),bundleBody([key]))).status,200);
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(conversationId)],[2,bytes(target.id)],[3,bytes(expiredId)]]));
    assert.equal((await signed(alice,'POST','/prekeys/claim',payload,{conversationId,recipientDeviceId:target.id,messageId:expiredId})).status,200);
  }
  const expired=targets.map(target=>envelope(alice,target,expiredId,0,randomBytes(64),6));await publishRoot('bob');now+=86400001;
  const expiry=await enqueue(alice,expired);assert.equal(expiry.status,409);assert.equal((await expiry.json()).error,'prekey_expired');
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:expiredId}}),0);

});
test('saved historical batches cannot expand to added devices or deliver to a revoked target',async()=>{
  const a=actor('fanout-a'),b=actor('fanout-b'),third=actor('fanout-b');
  for(const owner of [a.owner,b.owner]){
    owners.set(owner,{keys:generateKeyPairSync('ed25519'),directory:null});await db.user.create({data:{id:owner,displayName:owner}});
  }
  await publishRoot(a.owner,[a]);await publishRoot(b.owner,[b]);
  for(const [userId,contactUserId]of [[a.owner,b.owner],[b.owner,a.owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
  const channel=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:a.owner},{userId:b.owner}]}}});
  const oldId=randomUUID(),old=[envelope(a,b,oldId,1,randomBytes(64),6,channel.id)];
  await publishRoot(b.owner,[b,third]);
  assert.equal((await enqueue(a,old)).status,409);assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:oldId}}),0);
  const withThird=randomUUID(),batch=[b,third].map(target=>envelope(a,target,withThird,1,randomBytes(64),6,channel.id));
  third.revoked=true;await publishRoot(b.owner,[b,third]);
  assert.equal((await enqueue(a,batch)).status,409);assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:withThird}}),0);
});
test('historical directories require a signed active device and its exact pending delivery',async()=>{
  const id=randomUUID(),senderBefore=owners.get('alice')!.directory!,recipientBefore=owners.get('bob')!.directory!;
  assert.equal((await enqueue(alice,[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id,1,randomBytes(64),6)))).status,201);
  // Simulate an upgraded database whose current directory predates archiving.
  await db.nativeE2EEDirectoryRevision.delete({where:{userId_revision:{userId:'alice',revision:senderBefore.revision}}});
  await publishRoot('alice');await publishRoot('bob');
  const path=(owner:string,revision:number,message=id)=>'/directory/'+owner+'/revisions/'+revision+'/for/'+message;
  const archived=await signed(bob,'GET',path('alice',senderBefore.revision),Buffer.alloc(0));
  assert.equal(archived.status,200);assert.equal((await archived.json()).payload,b64(senderBefore.payload));
  const initial=await signed(bob,'GET','/directory/alice/initial',Buffer.alloc(0));assert.equal(initial.status,200);assert.equal((await initial.json()).payload,b64((await db.nativeE2EEDirectoryRevision.findUniqueOrThrow({where:{userId_revision:{userId:'alice',revision:1}}})).payload));
  assert.equal((await signed(outsider,'GET','/directory/bob/initial',Buffer.alloc(0))).status,404);
  const own=await signed(bob,'GET',path('bob',recipientBefore.revision),Buffer.alloc(0));assert.equal(own.status,200);
  assert.equal((await own.json()).payload,b64(recipientBefore.payload));
  assert.equal((await request('','GET',path('alice',senderBefore.revision))).status,401);
  assert.equal((await request('bob','GET',path('alice',senderBefore.revision))).status,400);
  assert.equal((await signed(outsider,'GET',path('alice',senderBefore.revision),Buffer.alloc(0))).status,404);
  assert.equal((await signed(bob,'GET',path('alice',senderBefore.revision+1),Buffer.alloc(0))).status,404);
  assert.equal((await signed(bob,'GET',path('alice',senderBefore.revision,randomUUID()),Buffer.alloc(0))).status,404);
  assert.equal((await signed(bob,'GET',path('outsider',1),Buffer.alloc(0))).status,404);
  const archivedRow=await db.nativeE2EEDirectoryRevision.findUniqueOrThrow({where:{userId_revision:{userId:'alice',revision:senderBefore.revision}}});
  assert.equal(b64(archivedRow.payload),b64(senderBefore.payload));
  const blocked=await db.friendship.create({data:{requesterUserId:'alice',recipientUserId:'bob',pairKey:'alice:bob',status:'blocked'}});
  assert.equal((await signed(bob,'GET',path('alice',senderBefore.revision),Buffer.alloc(0))).status,403);
  assert.equal((await signed(bob,'GET','/directory/alice/initial',Buffer.alloc(0))).status,404);
  await db.friendship.delete({where:{id:blocked.id}});
  const ackPayload=encodeCanonicalCBOR([bytes(id)]);
  assert.equal((await signed(bob,'POST','/acknowledgements',ackPayload,{messageIds:[id]})).status,200);
  assert.equal((await signed(bob,'GET',path('alice',senderBefore.revision),Buffer.alloc(0))).status,404);
});
test('archive conflicts and capacity refuse directory replacement atomically',async()=>{
  const previous=owners.get('outsider')!.directory!,proposal=rootDocument('outsider');
  const key={userId_revision:{userId:'outsider',revision:previous.revision}};
  await db.nativeE2EEDirectoryRevision.update({where:key,data:{signature:randomBytes(64)}});
  assert.equal((await signed(outsider,'PUT','/directory',encodeCanonicalCBOR(new Map<number,CborValue>([[1,proposal.payload],[2,proposal.signature]])),{payload:b64(proposal.payload),signature:b64(proposal.signature)})).status,409);
  assert.equal((await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:'outsider'}})).revision,previous.revision);
  await db.nativeE2EEDirectoryRevision.update({where:key,data:{signature:previous.signature}});
  const rows=Array.from({length:4095},(_,index)=>({userId:'outsider',revision:10000+index,payload:previous.payload,signature:previous.signature}));
  await db.nativeE2EEDirectoryRevision.createMany({data:rows});
  assert.equal((await signed(outsider,'PUT','/directory',encodeCanonicalCBOR(new Map<number,CborValue>([[1,proposal.payload],[2,proposal.signature]])),{payload:b64(proposal.payload),signature:b64(proposal.signature)})).status,409);
  assert.equal((await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:'outsider'}})).revision,previous.revision);
  await db.nativeE2EEDirectoryRevision.deleteMany({where:{userId:'outsider',revision:{gte:10000}}});
});
test('revoked devices lose prekeys and queued deliveries; root substitution and reactivation are rejected',async()=>{
  const id=randomUUID(),wires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,id,1,randomBytes(64),6));
  assert.equal((await enqueue(alice,wires)).status,201);
  const ack=async(a:Actor,messageId:string)=>signed(a,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(messageId)]),{messageIds:[messageId]});
  assert.equal((await ack(aliceOther,id)).status,200);assert.equal((await ack(bob,id)).status,200);
  const acknowledgedId=randomUUID(),acknowledgedWires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,acknowledgedId,1,randomBytes(64),6));
  assert.equal((await enqueue(alice,acknowledgedWires)).status,201);assert.equal((await ack(bobOther,acknowledgedId)).status,200);
  const acknowledgedBefore=await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bobOther.id,messageId:acknowledgedId}}});
  const file=attachmentBody(),fileWires=[aliceOther,bob,bobOther].map(target=>envelope(alice,target,file.messageId,1,randomBytes(64),2,conversationId,[bytes(file.id)]));
  assert.equal((await upload(alice,file)).status,200);assert.equal((await enqueue(alice,fileWires)).status,201);
  assert.equal((await ack(aliceOther,file.messageId)).status,200);assert.equal((await ack(bob,file.messageId)).status,200);
  assert.equal((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:file.id}})).storedBytes,file.byteCount);

  const revokedFile=attachmentBody();assert.equal((await upload(bobOther,revokedFile)).status,200);
  bobOther.revoked=true;await publishRoot('bob');
  assert.equal(await db.nativeE2EEBlob.count({where:{id:revokedFile.id}}),0);
  assert.equal((await upload(bobOther,attachmentBody())).status,403);
  assert.equal((await pending(bobOther)).status,403);
  assert.equal(await db.nativeE2EEHistoryCapability.count({where:{deviceId:bobOther.id}}),0);
  assert.equal((await signed(bobOther,'GET','/directory/bob/revisions/1/for/'+randomUUID(),Buffer.alloc(0))).status,403);
  const currentVersion=(await db.conversation.findUniqueOrThrow({where:{id:conversationId}})).privacySettingsVersion;
  assert.equal((await setRetention(bobOther,conversationId,currentVersion,60)).status,403);
  assert.equal(await db.nativeE2EEPrekey.count({where:{deviceId:bobOther.id}}),0);
  const canceled=await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bobOther.id,messageId:id}},include:{deliveryRevocation:true}});
  assert.equal(canceled.wire.length,0);assert.equal(canceled.acknowledgedAt,null);assert.ok(canceled.deliveryRevocation);
  assert.equal(await db.nativeE2EEEnvelope.count({where:{recipientDeviceId:bobOther.id,acknowledgedAt:null,deliveryRevocation:null}}),0);
  const retry=await enqueue(alice,wires);assert.equal(retry.status,200);const result=await retry.json();
  assert.equal(result.accepted,3);assert.deepEqual(result.delivery,{acknowledged:2,pending:0,canceled:1,peer:{acknowledged:1,pending:0,canceled:1}});
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:id}}),3);
  const acknowledgedAfter=await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bobOther.id,messageId:acknowledgedId}},include:{deliveryRevocation:true}});
  assert.deepEqual(acknowledgedAfter.acknowledgedAt,acknowledgedBefore.acknowledgedAt);assert.equal(acknowledgedAfter.deliveryRevocation,null);
  const cleared=await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:file.id}});assert.equal(cleared.storedBytes,0);assert.equal(cleared.ciphertext.length,0);assert.ok(cleared.clearedAt);
  const fileRetry=await enqueue(alice,fileWires);assert.equal(fileRetry.status,200);assert.equal((await fileRetry.json()).delivery.peer.canceled,1);
  assert.deepEqual(await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:file.id}}),cleared);
  await publishRoot('bob');
  const again=await db.nativeE2EEEnvelopeRevocation.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:bobOther.id,messageId:id}}});
  assert.deepEqual(again.revokedAt,canceled.deliveryRevocation!.revokedAt);
  const wrong=[envelope(alice,aliceOther,id,1,randomBytes(64),6),...wires.slice(1)];assert.equal((await enqueue(alice,wrong)).status,409);

  const otherRoot=generateKeyPairSync('ed25519'),forged=rootDocument('bob',undefined,otherRoot);
  assert.equal((await signed(bob,'PUT','/directory',encodeCanonicalCBOR(new Map<number,CborValue>([[1,forged.payload],[2,forged.signature]])),{payload:b64(forged.payload),signature:b64(forged.signature)})).status,400);
  const reactivated=rootDocument('bob',actors.filter(a=>a.owner==='bob').map(a=>({...a,revoked:false})));
  assert.equal((await signed(bob,'PUT','/directory',encodeCanonicalCBOR(new Map<number,CborValue>([[1,reactivated.payload],[2,reactivated.signature]])),{payload:b64(reactivated.payload),signature:b64(reactivated.signature)})).status,400);
});
test('all canceled peer deliveries are distinct from successful owner copies and cannot be requeued',async()=>{
  const a=actor('cancel-a'),own=actor('cancel-a'),b=actor('cancel-b'),other=actor('cancel-b');
  for(const owner of [a.owner,b.owner]){owners.set(owner,{keys:generateKeyPairSync('ed25519'),directory:null});await db.user.create({data:{id:owner,displayName:owner}});}
  await publishRoot(a.owner,[a,own]);await publishRoot(b.owner,[b,other]);
  for(const [userId,contactUserId]of [[a.owner,b.owner],[b.owner,a.owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
  const channel=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:a.owner},{userId:b.owner}]}}});
  const id=randomUUID(),wires=[own,b,other].map(target=>envelope(a,target,id,1,randomBytes(64),6,channel.id));assert.equal((await enqueue(a,wires)).status,201);
  assert.equal((await signed(own,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(id)]),{messageIds:[id]})).status,200);
  b.revoked=true;other.revoked=true;await publishRoot(b.owner,[b,other]);
  const retry=await enqueue(a,wires);assert.equal(retry.status,200);assert.deepEqual((await retry.json()).delivery,{acknowledged:1,pending:0,canceled:2,peer:{acknowledged:0,pending:0,canceled:2}});
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:id,acknowledgedAt:null,deliveryRevocation:null}}),0);
  assert.equal((await pending(b)).status,403);
  const newId=randomUUID();assert.equal((await enqueue(a,[envelope(a,own,newId,1,randomBytes(64),6,channel.id)])).status,409);
  assert.equal(await db.nativeE2EEEnvelope.count({where:{messageId:newId}}),0);
});
test('a revoked device cannot add replacement keys even with the account root and owner session',async()=>{
  assert.equal(bobOther.revoked,true);
  const replacement=actor('bob'),current=owners.get('bob')!.directory!,value=rootDocument('bob',[bob,bobOther,replacement]);
  const body={payload:b64(value.payload),signature:b64(value.signature)},payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,value.payload],[2,value.signature]]));
  const noProof=await request('bob','PUT','/directory',body);assert.equal(noProof.status,400);
  const removed=await signed(bobOther,'PUT','/directory',payload,body);assert.equal(removed.status,403);
  assert.equal((await db.nativeE2EEDirectory.findUniqueOrThrow({where:{userId:'bob'}})).revision,current.revision);
  assert.equal(await db.nativeE2EEDevice.count({where:{id:replacement.id}}),0);
  const checkedAgain=new NativeE2EERelay(db,audience,()=>now);
  await assert.rejects(checkedAgain.publishDirectory('bob',value.payload,value.signature,{userId:'bob',deviceId:bobOther.id}),error=>(error as {status?:number}).status===403);
  assert.equal(await db.nativeE2EEDevice.count({where:{id:replacement.id}}),0);

  const replay=proof(bob,'PUT','/directory',payload);
  assert.equal((await request('bob','PUT','/directory',body,replay)).status,200);
  owners.get('bob')!.directory=parseNativeDirectory(value.payload,value.signature);
  const another=actor('bob'),next=rootDocument('bob',[bob,bobOther,replacement,another]);
  const changed={payload:b64(next.payload),signature:b64(next.signature)};
  assert.equal((await request('bob','PUT','/directory',changed,replay)).status,401); // Root payload is bound to the proof.
  assert.equal(await db.nativeE2EEDevice.count({where:{id:another.id}}),0);
  const exact=await request('bob','PUT','/directory',body);assert.equal(exact.status,200); // Exact no-op retry only.
});
test('authenticated inventory bounds expired-offer cleanup and preserves delayed delivery and retry evidence',async()=>{
  const a=actor('maintenance');owners.set(a.owner,{keys:generateKeyPairSync('ed25519'),directory:null});
  await db.user.create({data:{id:a.owner,displayName:a.owner}});await publishRoot(a.owner,[a]);
  const channel=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:a.owner},{userId:'outsider'}]}}});
  const prekey=(deviceId:string,expired=true)=>({id:randomUUID(),deviceId,publicKey:randomBytes(32),signature:randomBytes(64),bindingSignature:randomBytes(64),directoryRevision:1,suite:NATIVE_BOOTSTRAP_SUITE,expiresAt:new Date(now+(expired?-1:86400000))});
  // Synthetic database rows exercise lifecycle predicates, not valid Olm traffic.
  const expired=Array.from({length:101},()=>prekey(a.id));
  const claimed=prekey(a.id),future=prekey(a.id,false),foreign=prekey(outsider.id);
  for(const row of [...expired,claimed,future,foreign])await db.nativeE2EEPrekey.create({data:row});
  const claim={senderDeviceId:outsider.id,recipientDeviceId:a.id,messageId:randomUUID(),conversationId:channel.id,prekeyId:claimed.id};
  await db.nativeE2EEPrekeyClaim.create({data:claim});
  const endpoint=(userId:string,deviceId:string,expired=true)=>({purpose:'call',sessionId:randomUUID(),userId,deviceId,expiresAt:new Date(now+(expired?-1:86400000))});
  const oldEndpoint=endpoint(a.owner,a.id),liveEndpoint=endpoint(a.owner,a.id,false),foreignEndpoint=endpoint('outsider',outsider.id);
  for(const row of [oldEndpoint,liveEndpoint,foreignEndpoint])await db.nativeE2EEMediaEndpoint.create({data:row});
  const blob=(old=true)=>({id:randomUUID(),senderDeviceId:a.id,conversationId:channel.id,messageId:randomUUID(),byteCount:64,wireDigest:randomBytes(32),ciphertext:randomBytes(64),storedBytes:64,createdAt:new Date(now-(old?86400001:0))});
  const orphan=blob(),recent=blob(false),unread=blob(),acked=blob();
  for(const row of [orphan,recent,unread,acked])await db.nativeE2EEBlob.create({data:row});
  for(const row of [unread,acked])await db.nativeE2EEEnvelope.create({data:{recipientDeviceId:outsider.id,messageId:row.messageId,senderDeviceId:a.id,replayId:randomUUID(),conversationId:channel.id,senderRevision:1,recipientRevision:1,wire:randomBytes(64),wireDigest:randomBytes(32),acknowledgedAt:row===acked?new Date(now):null}});
  const path='/prekeys';
  // Public route requires both the account session and a current device proof.
  assert.equal((await request(a.owner,'GET',path)).status,400);
  const relay=new NativeE2EERelay(db,audience,()=>now),scope={userId:a.owner,deviceId:a.id};
  await relay.prekeyInventory(scope);
  assert.equal(await db.nativeE2EEPrekey.count({where:{id:{in:expired.map(k=>k.id)}}}),1);
  assert.ok(await db.nativeE2EEPrekey.findUnique({where:{id:claimed.id}}));
  assert.ok(await db.nativeE2EEPrekey.findUnique({where:{id:future.id}}));
  assert.ok(await db.nativeE2EEPrekey.findUnique({where:{id:foreign.id}}));
  assert.equal(await db.nativeE2EEPrekeyClaim.count({where:claim}),1);
  assert.equal(await db.nativeE2EEMediaEndpoint.count({where:{sessionId:oldEndpoint.sessionId}}),0);
  assert.equal(await db.nativeE2EEMediaEndpoint.count({where:{sessionId:{in:[liveEndpoint.sessionId,foreignEndpoint.sessionId]}}}),2);
  assert.equal(await db.nativeE2EEBlob.findUnique({where:{id:orphan.id}}),null);
  assert.deepEqual(Buffer.from((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:unread.id}})).ciphertext),unread.ciphertext);
  assert.equal((await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:recent.id}})).storedBytes,64);
  const cleared=await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:acked.id}});
  assert.equal(cleared.storedBytes,0);assert.equal(cleared.ciphertext.length,0);assert.deepEqual(Buffer.from(cleared.wireDigest),acked.wireDigest);
  assert.equal(await db.nativeE2EEEnvelope.count({where:{senderDeviceId:a.id}}),2);
  await relay.prekeyInventory(scope);assert.equal(await db.nativeE2EEPrekey.count({where:{id:{in:expired.map(k=>k.id)}}}),0);
});
test('prekey retirement drains every bootstrap packet, preserves retries, and survives clock rollback',async()=>{
  const initialTime=now,a=actor('retire-a'),b=actor('retire-b');
  for(const entry of [a,b]){owners.set(entry.owner,{keys:generateKeyPairSync('ed25519'),directory:null});await db.user.create({data:{id:entry.owner,displayName:entry.owner}});await publishRoot(entry.owner,[entry]);}
  for(const [userId,contactUserId]of [[a.owner,b.owner],[b.owner,a.owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
  const channel=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:a.owner},{userId:b.owner}]}}});
  const offer=bundle(b),claimMessage=randomUUID();
  const retirement=(keys:Buffer[])=>signed(b,'POST','/prekeys/retire',encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,keys]])),{version:1,publicKeys:keys.map(b64)});
  const claim=(messageId:string)=>signed(a,'POST','/prekeys/claim',encodeCanonicalCBOR(new Map<number,CborValue>([[1,bytes(channel.id)],[2,bytes(b.id)],[3,bytes(messageId)]])),{conversationId:channel.id,recipientDeviceId:b.id,messageId});
  try{
    assert.equal((await signed(b,'POST','/prekeys',nativePrekeysRequestPayload([offer]),bundleBody([offer]))).status,200);
    assert.equal((await claim(claimMessage)).status,200);
    assert.deepEqual((await (await retirement([offer.publicKey])).json()).retired,[]); // Still live.
    const first=envelope(a,b,claimMessage,0,randomBytes(64),6,channel.id);
    const laterId=randomUUID(),later=envelope(a,b,laterId,0,randomBytes(64),6,channel.id,[],claimMessage);
    assert.equal((await enqueue(a,[first])).status,201);assert.equal((await enqueue(a,[later])).status,201);
    now=offer.expiresAt+1;
    assert.deepEqual((await (await retirement([offer.publicKey])).json()).retired,[]);
    assert.equal((await signed(b,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(claimMessage)]),{messageIds:[claimMessage]})).status,200);
    assert.deepEqual((await (await retirement([offer.publicKey])).json()).retired,[]); // Second bootstrap packet still queued.
    assert.equal((await signed(b,'POST','/acknowledgements',encodeCanonicalCBOR([bytes(laterId)]),{messageIds:[laterId]})).status,200);
    assert.deepEqual((await (await retirement([offer.publicKey])).json()),{version:1,retired:[b64(offer.publicKey)]});
    assert.equal(await db.nativeE2EEPrekeyClaim.count({where:{recipientDeviceId:b.id,messageId:claimMessage}}),1);
    now=initialTime+1; // A wall-clock rollback must not resurrect the key.
    assert.deepEqual((await (await retirement([offer.publicKey])).json()).retired,[b64(offer.publicKey)]);
    assert.equal((await signed(b,'POST','/prekeys',nativePrekeysRequestPayload([offer]),bundleBody([offer]))).status,409);
    assert.equal((await claim(claimMessage)).status,409);assert.equal((await claim(randomUUID())).status,409);
    assert.equal((await enqueue(a,[envelope(a,b,randomUUID(),0,randomBytes(64),6,channel.id,[],claimMessage)])).status,409);
    // Previously accepted exact bytes retain successful acceptance after cleanup.
    assert.equal((await enqueue(a,[first])).status,200);assert.equal((await enqueue(a,[later])).status,200);
    assert.equal((await signed(b,'GET','/prekeys',Buffer.alloc(0)).then(r=>r.json())).available,0);
    const absent=bundle(b);assert.deepEqual((await (await retirement([absent.publicKey])).json()).retired,[b64(absent.publicKey)]);
    assert.equal((await signed(b,'POST','/prekeys',nativePrekeysRequestPayload([absent]),bundleBody([absent]))).status,409);
    assert.equal((await request(b.owner,'POST','/prekeys/retire',{version:1,publicKeys:[b64(offer.publicKey)]})).status,400);
    const wrong=await request(a.owner,'POST','/prekeys/retire',{version:1,publicKeys:[b64(offer.publicKey)]},proof(b,'POST','/prekeys/retire',encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,[offer.publicKey]]]))));assert.equal(wrong.status,403);
    await assert.rejects(new NativeE2EERelay(db,audience,()=>now).retirePrekeys({userId:b.owner,deviceId:b.id},[offer.publicKey,offer.publicKey]),error=>(error as any).code==='invalid_prekey_retirement');
  }finally{now=initialTime;}
});
test('switching the rehearsal gate off stops delivery and does not permit a legacy downgrade',async()=>{
  enabled=false;
  assert.equal((await pending(bob)).status,503);
  assert.equal((await request('','GET','/status').then(r=>r.json())).enabled,false);
  assert.equal((await db.conversation.findUniqueOrThrow({where:{id:conversationId}})).nativeE2EERequired,true);
});


test('two-account test admission never changes public production status or grants a third account',async()=>{
 enabled=false;
 accountTest={version:1,purpose:'owner-two-account-development-test',sourceCommit:'a'.repeat(40),users:['alice','bob'],startsAt:now-1,expiresAt:now+60000};
 try{
  const publicStatus=await (await request('','GET','/status')).json();
  assert.equal(publicStatus.enabled,false);assert.equal(publicStatus.stage,'security_review_required');assert.equal(publicStatus.accountTest,undefined);
  assert.equal((await request('','GET','/account-test/status')).status,401);
  assert.equal((await request('outsider','GET','/account-test/status')).status,503);
  assert.equal((await request('outsider','GET','/directory')).status,503);
  const own=await request('alice','GET','/account-test/status');assert.equal(own.status,200);
  const status=await own.json();assert.equal(status.stage,'account_test');assert.equal(status.accountTest.ownerId,'alice');assert.equal(status.deviceManagementVersion,undefined);assert.equal(status.deviceLinkVersion,undefined);
  const scoped=new NativeE2EERelay(db,audience,()=>now,owner=>['alice','bob'].includes(owner));
  await assert.rejects(scoped.ownDirectory('outsider'),(e:any)=>e.code==='native_account_test_not_admitted');
  await assert.rejects(scoped.directory({userId:'alice',deviceId:alice.id},'outsider'),(e:any)=>['native_account_test_not_admitted','device_not_active'].includes(e.code));
  const foreign=rootDocument('outsider');
  await assert.rejects(scoped.publishDirectory('outsider',foreign.payload,foreign.signature),(e:any)=>e.code==='native_account_test_not_admitted');
  accountTest=null;
  assert.equal((await request('alice','GET','/directory')).status,503);
 }finally{accountTest=null;enabled=true;}
});

test('larger binary attachments require current sender capability, proof and digest without changing quota',async()=>{
  const data=Buffer.alloc(9*1024*1024,73),body=attachmentBody(randomUUID(),randomUUID(),conversationId,data);
  const send=()=>fetch(base+'/attachments-binary',{method:'POST',headers:{'content-type':'application/octet-stream','x-test-user':alice.owner,
    'x-oneway-attachment-id':body.id,'x-oneway-conversation-id':body.conversationId,'x-oneway-message-id':body.messageId,
    'x-oneway-wire-digest':body.wireDigest,...proof(alice,'POST','/attachments-binary',attachmentPayload(body))},body:data});
  const capability=await db.nativeE2EEDeviceCapability.findUnique({where:{deviceId:alice.id}});
  await db.nativeE2EEDeviceCapability.upsert({where:{deviceId:alice.id},create:{deviceId:alice.id,attachmentVersion:1},update:{attachmentVersion:1}});
  try{
    assert.equal((await send()).status,409);
    assert.equal(await db.nativeE2EEBlob.count({where:{id:body.id}}),0);
    const response=await signed(alice,'POST','/capabilities',encodeCanonicalCBOR(new Map<number,CborValue>([[1,2]])),{attachmentVersion:2});
    assert.equal(response.status,200);assert.equal((await response.json()).attachmentVersion,2);
    assert.equal((await send()).status,200);
    assert.equal((await send()).status,200,'exact content retry is idempotent');
    const stored=await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:body.id}});assert.equal(stored.byteCount,data.length);assert.deepEqual(stored.ciphertext,data);
    data[0]^=1;assert.equal((await send()).status,400,'digest/signature cannot authenticate modified bytes');
  }finally{
    await db.nativeE2EEBlob.deleteMany({where:{id:body.id}});
    if(capability)await db.nativeE2EEDeviceCapability.update({where:{deviceId:alice.id},data:{attachmentVersion:capability.attachmentVersion}});
    else await db.nativeE2EEDeviceCapability.deleteMany({where:{deviceId:alice.id}});
  }
});
