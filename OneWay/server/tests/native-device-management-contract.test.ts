// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import {after,before,beforeEach,test} from 'node:test';
import {generateKeyPairSync,randomBytes,randomUUID,sign,type KeyObject} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';
import {authMiddleware} from '../src/middleware/auth';
import {nativeAccountAuthentication} from '../src/middleware/nativeAccountAuth';
import {nativeE2EERouter} from '../src/routes/nativeE2EE';
import {nativeOwnerPairAdmission} from '../src/services/security/NativeOwnerPairAdmission';
import {nativeRequestSigningBytes} from '../src/services/security/NativeE2EERelay';
import {nativeDirectorySigningBytes,parseNativeDirectory,type NativeDirectory} from '../src/services/security/NativeDeviceDirectory';
import {CborValue,encodeCanonicalCBOR} from '../src/services/security/DeterministicCBOR';

// Disposable accounts, signing material and SQLite only. This checks existing
// HTTP interoperability, not client handoff grants or a real release approval.
const folder=mkdtempSync(join(tmpdir(),'oneway-device-management-contract-'));
const database='file:'+join(folder,'test.db'),db=new PrismaClient({datasources:{db:{url:database}}});
const audience='urn:oneway:native:production:v1',secret=randomBytes(48).toString('hex');
const start=Date.now(),expiry=start+60000,commit='b'.repeat(40);
type Mode='released'|'held'|'rehearsal'|'pair'|'legacy';
let mode:Mode='released',now=start,base='';
let server:ReturnType<express.Express['listen']>;
const bytes=(id:string)=>Buffer.from(id.replace(/-/g,''),'hex');
const raw=(key:KeyObject)=>key.export({type:'spki',format:'der'}).subarray(-32) as Buffer;
const b64=(value:Uint8Array)=>Buffer.from(value).toString('base64');
const device=()=>({id:randomUUID(),keys:generateKeyPairSync('ed25519'),curve:raw(generateKeyPairSync('x25519').publicKey),revoked:false});
type Device=ReturnType<typeof device>;
const account=()=>({id:randomUUID(),root:generateKeyPairSync('ed25519'),issuer:device()});
type Account=ReturnType<typeof account>;
const primary=account(),peer=account(),outside=account();
const pairConfig={version:1,purpose:'owner-approved-onp-pair-test',audience,sourceCommit:commit,
  users:[primary.id,peer.id],startsAt:start-1,expiresAt:expiry};
const pairEnv={NODE_ENV:'production',DATABASE_URL:database,ONEWAY_NATIVE_E2EE_AUDIENCE:audience,
  RENDER_GIT_COMMIT:commit,ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG:JSON.stringify(pairConfig)};
const bearer=(owner:string)=>'Bearer '+jwt.sign({},secret,{subject:owner,expiresIn:3600});
function request(owner:string|undefined,method:string,path:string,body?:unknown,headers:Record<string,string>={}){
  return fetch(base+path,{method,headers:{...(owner?{Authorization:bearer(owner)}:{}),'content-type':'application/json',...headers},
    body:body===undefined?undefined:JSON.stringify(body)});
}
function proof(owner:string,actor:Device,method:string,path:string,payload=Buffer.alloc(0)){
  const value={deviceId:actor.id,nonce:randomBytes(16).toString('hex'),timestamp:now};
  return {'x-oneway-device-id':actor.id,'x-oneway-request-nonce':value.nonce,'x-oneway-request-time':String(now),
    'x-oneway-device-signature':b64(sign(null,nativeRequestSigningBytes(audience,owner,value,method,'/api/native-e2ee'+path,payload),actor.keys.privateKey))};
}
const signedGet=(owner:Account,actor:Device,path:string)=>request(owner.id,'GET',path,undefined,proof(owner.id,actor,'GET',path));
function document(owner:Account,devices:Device[],previous?:NativeDirectory,root=owner.root){
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,owner.id],[3,raw(root.publicKey)],
    [4,(previous?.revision||0)+1],[5,previous?.digest||Buffer.alloc(32)],
    [6,[...devices].sort((a,b)=>Buffer.compare(bytes(a.id),bytes(b.id))).map(d=>new Map<number,CborValue>([
      [1,bytes(d.id)],[2,d.curve],[3,raw(d.keys.publicKey)],[4,d.revoked?1:0]]))]]));
  const signature=sign(null,nativeDirectorySigningBytes(payload),root.privateKey);
  return parseNativeDirectory(payload,signature);
}
const body=(value:NativeDirectory)=>({payload:b64(value.payload),signature:b64(value.signature)});
function put(owner:Account,value:NativeDirectory,actor?:Device){
  const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,value.payload],[2,value.signature]]));
  return request(owner.id,'PUT','/directory',body(value),actor?proof(owner.id,actor,'PUT','/directory',payload):{});
}
async function snapshot(owner:Account){
  return {directory:await db.nativeE2EEDirectory.findUnique({where:{userId:owner.id}}),
    devices:await db.nativeE2EEDevice.findMany({where:{userId:owner.id},orderBy:{id:'asc'}}),
    history:await db.nativeE2EEDirectoryRevision.findMany({where:{userId:owner.id},orderBy:{revision:'asc'}})};
}
async function newAccount(){
  const owner=account();await db.user.create({data:{id:owner.id,displayName:'Fictional directory contract account'}});return owner;
}
async function confirm(owner:Account,expected:NativeDirectory){
  const response=await request(owner.id,'GET','/directory');assert.equal(response.status,200,await response.clone().text());
  const value=await response.json();assert.deepEqual(value,body(expected));
  const checked=parseNativeDirectory(Buffer.from(value.payload,'base64'),Buffer.from(value.signature,'base64'));
  assert.equal(checked.revision,expected.revision);assert.deepEqual(checked.digest,expected.digest);
  assert.deepEqual(checked.rootKey,expected.rootKey);assert.deepEqual(checked.devices,expected.devices);
}
before(async()=>{
  writeFileSync(join(folder,'test.db'),'');
  const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{
    env:{...process.env,DATABASE_URL:database,NODE_ENV:'test'},encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);
  process.env.NODE_ENV='test';process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='true';
  delete process.env.ONEWAY_DEV_AUTH_TOKEN;global.__prisma=db;
  for(const owner of [primary,peer,outside])await db.user.create({data:{id:owner.id,displayName:'Fictional directory contract role'}});
  const app=express();app.use(express.json());
  app.use('/api/native-e2ee',nativeE2EERouter({db,audience,clock:()=>now,
    production:()=>mode==='released',enabled:()=>mode==='rehearsal',
    ownerPairTest:()=>mode==='pair'?nativeOwnerPairAdmission(pairEnv,now):null,
    accountTest:()=>mode==='legacy'?{version:1,purpose:'owner-two-account-development-test',sourceCommit:commit,
      users:[primary.id,peer.id],startsAt:start-1,expiresAt:expiry}:null,
    authenticate:nativeAccountAuthentication(authMiddleware)}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/native-e2ee';
});
beforeEach(()=>{mode='released';now=start;});
after(async()=>{
  if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
  await db.$disconnect();delete global.__prisma;rmSync(folder,{recursive:true,force:true});
});

test('globally released status advertises the existing complete v1 directory contract without enrolling a device',async()=>{
  const before=await snapshot(primary),response=await request(undefined,'GET','/status');assert.equal(response.status,200);
  const status=await response.json();assert.equal(status.enabled,true);assert.equal(status.stage,'production');
  for(const field of ['deviceLinkVersion','deviceManagementVersion','directoryUpdateProofVersion','mediaEndpointVersion',
    'directoryHistoryVersion','historicalEnqueueVersion','deliveryStateVersion'])assert.equal(status[field],1,field);
  assert.equal(status.activation,undefined);assert.equal(status.postQuantum,false);
  assert.match(response.headers.get('cache-control')||'',/no-store/);
  assert.deepEqual(await snapshot(primary),before);
});
test('held rehearsal legacy and scoped-pair statuses preserve their prior device-capability omissions',async()=>{
  const omitted=(value:any)=>{assert.equal(value.deviceLinkVersion,undefined);assert.equal(value.deviceManagementVersion,undefined);};
  mode='held';const held=await(await request(primary.id,'GET','/status')).json();omitted(held);
  assert.equal(held.enabled,false);assert.equal(held.stage,'security_review_required');
  mode='rehearsal';const rehearsal=await(await request(primary.id,'GET','/status')).json();omitted(rehearsal);
  assert.equal(rehearsal.enabled,true);assert.equal(rehearsal.stage,'rehearsal');
  mode='legacy';const ordinary=await(await request(primary.id,'GET','/status')).json();omitted(ordinary);assert.equal(ordinary.enabled,false);
  const legacy=await request(primary.id,'GET','/account-test/status');assert.equal(legacy.status,200);
  const legacyStatus=await legacy.json();omitted(legacyStatus);assert.equal(legacyStatus.stage,'account_test');
  mode='pair';
  for(const owner of [primary,peer]){
    const response=await request(owner.id,'GET','/status');assert.equal(response.status,200);
    const scoped=await response.json();omitted(scoped);assert.equal(scoped.stage,'production');
    assert.deepEqual(scoped.activation,{kind:'owner-approved-pair-test',expiresAt:expiry,independentReviewClaimed:false});
  }
  for(const owner of [undefined,outside.id]){
    const heldPair=await(await request(owner,'GET','/status')).json();omitted(heldPair);assert.equal(heldPair.enabled,false);
  }
  assert.equal((await request(primary.id,'GET','/account-test/status')).status,503);
  now=expiry;const expired=await(await request(primary.id,'GET','/status')).json();omitted(expired);assert.equal(expired.enabled,false);
  assert.equal((await request(primary.id,'GET','/directory')).status,503);
  assert.deepEqual((await snapshot(primary)).devices,[]);
});
test('released directory APIs add confirm use and revoke a linked device with the existing signed proof contract',async()=>{
  const owner=await newAccount(),receiving=device();
  const status=await(await request(owner.id,'GET','/status')).json();assert.equal(status.deviceLinkVersion,1);assert.equal(status.deviceManagementVersion,1);
  assert.equal((await request(owner.id,'GET','/directory')).status,404);
  const initial=document(owner,[owner.issuer]);assert.equal((await put(owner,initial)).status,200);await confirm(owner,initial);
  const added=document(owner,[owner.issuer,receiving],initial),addResponse=await put(owner,added,owner.issuer);
  assert.equal(addResponse.status,200,await addResponse.clone().text());
  assert.deepEqual(await addResponse.json(),{revision:2,digest:b64(added.digest)});await confirm(owner,added);
  assert.equal((await signedGet(owner,receiving,'/prekeys')).status,200);
  assert.equal((await put(owner,added)).status,200);await confirm(owner,added); // Exact reply-loss retry only.
  const revoked=document(owner,[owner.issuer,{...receiving,revoked:true}],added);
  assert.equal((await put(owner,revoked,owner.issuer)).status,200);await confirm(owner,revoked);
  const denied=await signedGet(owner,receiving,'/prekeys');assert.equal(denied.status,403);
  assert.deepEqual(await denied.json(),{error:'device_not_active'});
  assert.equal((await signedGet(owner,owner.issuer,'/prekeys')).status,200);
  assert.deepEqual((await snapshot(owner)).history.map(row=>row.revision),[1,2,3]);
});
test('an existing directory still requires its active owner device and preserves state after denied changes',async()=>{
  const owner=await newAccount(),receiving=device(),other=await newAccount();
  const initial=document(owner,[owner.issuer]);assert.equal((await put(owner,initial)).status,200);
  const otherInitial=document(other,[other.issuer]);assert.equal((await put(other,otherInitial)).status,200);
  const proposed=document(owner,[owner.issuer,receiving],initial),before=await snapshot(owner);
  assert.equal((await put(owner,proposed)).status,400);
  assert.equal((await put(owner,proposed,receiving)).status,403);
  assert.equal((await put(owner,proposed,other.issuer)).status,403);
  const changedRoot=document(owner,[owner.issuer,receiving],initial,generateKeyPairSync('ed25519'));
  assert.equal((await put(owner,changedRoot,owner.issuer)).status,400);
  assert.deepEqual(await snapshot(owner),before);
  assert.equal((await put(owner,proposed,owner.issuer)).status,200);
  const linked=await snapshot(owner);assert.equal((await put(owner,initial,owner.issuer)).status,400);
  const revoked=document(owner,[owner.issuer,{...receiving,revoked:true}],proposed);
  assert.equal((await put(owner,revoked,owner.issuer)).status,200);
  const replacement=device(),next=document(owner,[owner.issuer,{...receiving,revoked:true},replacement],revoked),afterRevocation=await snapshot(owner);
  assert.equal((await put(owner,next,receiving)).status,403);
  assert.deepEqual(await snapshot(owner),afterRevocation);
  assert.equal(linked.directory!.revision,2);assert.equal(afterRevocation.directory!.revision,3);
});
test('held admission blocks first enrollment and existing directory changes without modifying stored identity',async()=>{
  const enrolled=await newAccount(),fresh=await newAccount(),initial=document(enrolled,[enrolled.issuer]);
  assert.equal((await put(enrolled,initial)).status,200);
  const replacement=device(),proposed=document(enrolled,[enrolled.issuer,replacement],initial);
  const enrolledBefore=await snapshot(enrolled),freshBefore=await snapshot(fresh);
  mode='held';
  assert.equal((await put(enrolled,proposed,enrolled.issuer)).status,503);
  assert.equal((await put(fresh,document(fresh,[fresh.issuer]))).status,503);
  assert.equal((await request(enrolled.id,'GET','/directory')).status,503);
  assert.equal((await request(undefined,'GET','/directory')).status,401);
  assert.deepEqual(await snapshot(enrolled),enrolledBefore);assert.deepEqual(await snapshot(fresh),freshBefore);
});
