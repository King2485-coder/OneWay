// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {chmodSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import express from 'express';
import {nativeProductionAdmission,NATIVE_RELEASE_SIGNATURE_DOMAIN} from '../src/services/security/NativeProductionAdmission';
import {nativeE2EERouter} from '../src/routes/nativeE2EE';
const now=1800000000000,commit='a'.repeat(40),sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
// These temporary documents/keys are deliberately NOT real approvals.
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'oneway-release-test-')));chmodSync(root,0o700);const keys=generateKeyPairSync('ed25519');
 const names=['security-review.pdf','export-determination.pdf','binary-provenance.json'];for(const n of names)writeFileSync(join(root,n),'NOT A REAL APPROVAL: '+n,{mode:0o600});
 const policy={version:1,purpose:'oneway-native-production-release',audience:'urn:oneway:native:production:v1',serverCommit:commit,iosExecutableSHA256:'b'.repeat(64),iosPackageSHA256:'c'.repeat(64),issuedAt:now-1,scope:'all-compatible-direct-accounts',security:{approved:true,reportSHA256:sha(readFileSync(join(root,names[0]))),openCritical:0,openHigh:0,openMedium:0},export:{approved:true,reportSHA256:sha(readFileSync(join(root,names[1])))},binaryLicensing:{permissiveOnly:true,reportSHA256:sha(readFileSync(join(root,names[2])))}};
 const save=(v:object=policy)=>{const payload=Buffer.from(JSON.stringify(v));writeFileSync(join(root,'approval.json'),JSON.stringify({version:1,payload:payload.toString('base64'),signature:sign(null,Buffer.concat([NATIVE_RELEASE_SIGNATURE_DOMAIN,payload]),keys.privateKey).toString('base64')}),{mode:0o600});};save();
 const env={NODE_ENV:'production',DATABASE_URL:'file:/private/oneway.db',ONEWAY_NATIVE_E2EE_AUDIENCE:policy.audience,RENDER_GIT_COMMIT:commit,ONEWAY_NATIVE_RELEASE_BUNDLE:root,ONEWAY_NATIVE_RELEASE_PUBLIC_KEY:keys.publicKey.export({format:'pem',type:'spki'}).toString()};return{root,policy,save,env,close:()=>rmSync(root,{recursive:true,force:true})};
}
test('signed production admission binds baseline and complete evidence; no defaults enable it',()=>{const f=fixture();try{
 assert.deepEqual(nativeProductionAdmission(f.env,now),f.policy);assert.ok(Object.isFrozen(nativeProductionAdmission(f.env,now)));
 for(const key of ['ONEWAY_NATIVE_RELEASE_BUNDLE','ONEWAY_NATIVE_RELEASE_PUBLIC_KEY','RENDER_GIT_COMMIT'])assert.equal(nativeProductionAdmission({...f.env,[key]:''},now),null);
 for(const change of [{NODE_ENV:'test'},{DATABASE_URL:'postgres://invalid'},{ONEWAY_NATIVE_E2EE_REHEARSAL:'true'},{ONEWAY_NATIVE_E2EE_AUDIENCE:'other'},{RENDER_GIT_COMMIT:'c'.repeat(40)}])assert.equal(nativeProductionAdmission({...f.env,...change},now),null);
 assert.equal(nativeProductionAdmission(f.env,now-10),null);assert.equal(nativeProductionAdmission({},now),null);
}finally{f.close();}});
for(const [name,clock]of [['NaN',Number.NaN],['Infinity',Number.POSITIVE_INFINITY],['negative',-1]] as const){
 test(`an invalid ${name} evaluation clock cannot admit an otherwise valid signed release`,()=>{const f=fixture();try{
  assert.deepEqual(nativeProductionAdmission(f.env,now),f.policy);
  assert.equal(nativeProductionAdmission(f.env,clock),null);
  assert.deepEqual(nativeProductionAdmission(f.env,now),f.policy);
 }finally{f.close();}});
}
test('signed denials, unresolved findings and wrong scope stay closed',()=>{const f=fixture();try{
 for(const change of [{purpose:'owner-two-account-development-test'},{scope:'all-users-including-legacy'},{extra:true},{security:{...f.policy.security,approved:false}},{security:{...f.policy.security,openHigh:1}},{security:{...f.policy.security,openCritical:1}},{security:{...f.policy.security,openMedium:1}},{export:{...f.policy.export,approved:false}},{binaryLicensing:{...f.policy.binaryLicensing,permissiveOnly:false}}]){f.save({...f.policy,...change});assert.equal(nativeProductionAdmission(f.env,now),null);}
}finally{f.close();}});
test('tampering, wrong keys, unsafe files and missing evidence revoke cached approval',()=>{const f=fixture();try{
 assert.ok(nativeProductionAdmission(f.env,now));writeFileSync(join(f.root,'security-review.pdf'),'changed');assert.equal(nativeProductionAdmission(f.env,now),null);
 writeFileSync(join(f.root,'security-review.pdf'),'NOT A REAL APPROVAL: security-review.pdf');assert.ok(nativeProductionAdmission(f.env,now));
 const other=generateKeyPairSync('ed25519').publicKey.export({format:'pem',type:'spki'}).toString();assert.equal(nativeProductionAdmission({...f.env,ONEWAY_NATIVE_RELEASE_PUBLIC_KEY:other},now),null);
 const path=join(f.root,'approval.json'),e=JSON.parse(readFileSync(path,'utf8'));e.signature=Buffer.alloc(64).toString('base64');writeFileSync(path,JSON.stringify(e));assert.equal(nativeProductionAdmission(f.env,now),null);
 f.save();chmodSync(path,0o644);assert.equal(nativeProductionAdmission(f.env,now),null);chmodSync(path,0o600);
 unlinkSync(join(f.root,'export-determination.pdf'));symlinkSync(join(f.root,'security-review.pdf'),join(f.root,'export-determination.pdf'));assert.equal(nativeProductionAdmission(f.env,now),null);
}finally{f.close();}});
test('enable flag and oversized JSON cannot replace signed release approval',()=>{const f=fixture();try{
 unlinkSync(join(f.root,'approval.json'));assert.equal(nativeProductionAdmission({...f.env,ONEWAY_NATIVE_E2EE_ENABLED:'true'},now),null);
 writeFileSync(join(f.root,'approval.json'),' '.repeat(32769),{mode:0o600});assert.equal(nativeProductionAdmission(f.env,now),null);
}finally{f.close();}});
test('local production status preserves JWT requirements and closes after approval removal',async()=>{
 const f=fixture(),app=express();app.use('/api/native-e2ee',nativeE2EERouter({db:{} as never,audience:f.policy.audience,enabled:()=>false,production:()=>nativeProductionAdmission(f.env,now)!==null,authenticate:(_req,res)=>{res.status(401).json({error:'authentication_required'});}}));const server=app.listen(0,'127.0.0.1');try{
 await new Promise<void>(resolve=>server.on('listening',resolve));const a=server.address();assert.ok(a&&typeof a!=='string');const url=`http://127.0.0.1:${a.port}/api/native-e2ee`;
 assert.equal((await(await fetch(url+'/status')).json()).stage,'production');assert.equal((await fetch(url+'/inbox')).status,401);
 unlinkSync(join(f.root,'approval.json'));const denied=await(await fetch(url+'/status')).json();assert.equal(denied.enabled,false);assert.equal(denied.stage,'security_review_required');
}finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));f.close();}});
test('authenticated synthetic directory access closes before DB reads when actual fixture approval is removed',async()=>{
 // Router auth and opaque directory bytes are fixtures, not a real JWT, directory signature or E2EE approval.
 const f=fixture(),owner='synthetic-production-owner',authorization='Bearer NOT-A-REAL-JWT-fixture';
 const directory={payload:Buffer.from('synthetic opaque directory bytes'),signature:Buffer.alloc(64,7)};
 let activeChecks=0,directoryReads=0;
 const db={user:{count:async(args:{where:unknown})=>{
   assert.deepEqual(args.where,{id:{in:[owner]},accountStatus:'active',loginDisabledAt:null,publicProfileHiddenAt:null});
   activeChecks++;return 1;
 }},nativeE2EEDirectory:{findUnique:async(args:{where:{userId:string}})=>{
   assert.deepEqual(args,{where:{userId:owner}});directoryReads++;return directory;
 }}};
 const app=express();app.use('/api/native-e2ee',nativeE2EERouter({db:db as never,audience:f.policy.audience,enabled:()=>false,
   production:()=>nativeProductionAdmission(f.env,now)!==null,authenticate:(req,res,next)=>{
     if(req.get('authorization')!==authorization){res.status(401).json({error:'authentication_required'});return;}
     Object.assign(req,{userId:owner});next();
   }}));
 const server=app.listen(0,'127.0.0.1');try{
   await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');
   const url=`http://127.0.0.1:${address.port}/api/native-e2ee/directory`;
   const request=()=>fetch(url,{headers:{Authorization:authorization}});
   const admitted=await request();assert.equal(admitted.status,200);
   assert.deepEqual(await admitted.json(),{payload:directory.payload.toString('base64'),signature:directory.signature.toString('base64')});
   assert.deepEqual({activeChecks,directoryReads},{activeChecks:1,directoryReads:1});
   unlinkSync(join(f.root,'approval.json'));
   const revoked=await request();assert.equal(revoked.status,503);
   assert.deepEqual(await revoked.json(),{error:'native_e2ee_security_review_required'});
   assert.deepEqual({activeChecks,directoryReads},{activeChecks:1,directoryReads:1});
 }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));f.close();}
});
