// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHash} from 'node:crypto';
import {PrismaClient,Prisma} from '@prisma/client';
import {mayCommunicate as accountMayCommunicate,approvedContacts} from '../AccountVisibility';
import {CborValue,encodeCanonicalCBOR,decodeCanonicalCBOR} from './DeterministicCBOR';
import {parseNativeDirectory,validateDirectoryTransition,verifyDeviceSignature} from './NativeDeviceDirectory';
import {parseNativeEnvelope,authenticateNativeEnvelope,nativeUUID} from './NativeEnvelope';

import {NativeMediaSession,NativeMediaPurpose} from './NativeMediaSessions';

type Tx=Prisma.TransactionClient;
export class NativeRelayError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
export type NativeRequestProof={deviceId:string;nonce:string;timestamp:number;signature:Buffer};
export type NativeActor={userId:string;deviceId:string};
export const NATIVE_BOOTSTRAP_SUITE='OW-NATIVE-OLM-1';
export const NATIVE_ATTACHMENT_MAX_BYTES=20*1024*1024+28;
const ATTACHMENT_QUOTA=64*1024*1024;
export type NativePrekeyBundle={publicKey:Buffer;signature:Buffer;bindingSignature:Buffer;directoryRevision:number;suite:string;expiresAt:number};
// Preserve the deployed contact/friendship/social block policy. Self-access is
// enrollment/inbox access, not permission to bypass another person's consent.
async function mayCommunicate(db:Pick<PrismaClient,'user'|'oneWayContact'|'friendship'|'socialBlock'|'$queryRawUnsafe'|'$executeRawUnsafe'>,left:string,right:string):Promise<boolean>{
  const ids=[...new Set([left,right])];
  if(ids.some(id=>!id||id.length>128))return false;
  if(await db.user.count({where:{id:{in:ids},accountStatus:'active',loginDisabledAt:null,publicProfileHiddenAt:null}})!==ids.length)return false;
  return left===right || accountMayCommunicate(db,left,right);
}
const zeroUUID='00000000-0000-0000-0000-000000000000';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest();
const fail=(status:number,code:string):never=>{throw new NativeRelayError(status,code);};
const uuidBytes=(value:string):Buffer=>Buffer.from(value.replace(/-/g,''),'hex');
const unpadded=(b:Uint8Array)=>Buffer.from(b).toString('base64').replace(/=+$/,'');

export function nativeRequestSigningBytes(audience:string,userId:string,proof:Omit<NativeRequestProof,'signature'>,method:string,path:string,payload:Buffer):Buffer {
  return Buffer.concat([Buffer.from('OneWay.NativeRequest.Signature.1\0'),encodeCanonicalCBOR(new Map<number,CborValue>([
    [1,audience],[2,method],[3,path],[4,hash(payload)],[5,Buffer.from(proof.nonce,'hex')],[6,proof.timestamp],[7,userId],[8,uuidBytes(proof.deviceId)]
  ]))]);
}
export function nativePrekeySigningBytes(owner:string,deviceId:string,curveKey:Buffer,signingKey:Buffer,bundle:NativePrekeyBundle):Buffer {
  return Buffer.concat([Buffer.from('OneWay.NativePrekey.Signature.1\0'),encodeCanonicalCBOR(new Map<number,CborValue>([
    [1,owner],[2,uuidBytes(deviceId)],[3,curveKey],[4,signingKey],[5,bundle.publicKey],[6,1],
    [7,bundle.directoryRevision],[8,bundle.expiresAt],[9,bundle.signature]
  ]))]);
}

/** Opaque relay. It has no API or field for any client private key or plaintext. */
export class NativeE2EERelay {
  constructor(private readonly db:PrismaClient,readonly audience:string,private readonly clock:()=>number=Date.now,private readonly ownerAllowed:(owner:string)=>boolean=()=>true){}
  private async mayCommunicate(db:Parameters<typeof mayCommunicate>[0],left:string,right:string){
    if(!this.ownerAllowed(left)||!this.ownerAllowed(right))return fail(503,'native_account_test_not_admitted');
    return await mayCommunicate(db,left,right);
  }
  private async transaction<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
    for(let attempt=0;;attempt++){
      try{return await this.db.$transaction(work,{maxWait:5000,timeout:10000});}
      catch(error){
        const code=(error as {code?:string})?.code;
        if(attempt>=2||!['P2034','P1008','P2028'].includes(code||''))throw error;
        await new Promise(resolve=>setTimeout(resolve,5*(attempt+1)));
      }
    }
  }
  private async activeDevice(tx:Tx,actor:NativeActor){
    const device=await tx.nativeE2EEDevice.findUnique({where:{id:actor.deviceId},include:{directory:true}});
    if(!device||device.userId!==actor.userId||device.revoked||!await this.mayCommunicate(tx,actor.userId,actor.userId))return fail(403,'device_not_active');
    return device;
  }
  private async conversation(tx:Tx,id:string,userId:string){
    const conversation=await tx.conversation.findFirst({where:{id,type:{in:['direct','native_control']},participants:{some:{userId}}},include:{participants:true}});
    if(!conversation||conversation.participants.length!==2)return fail(404,'conversation_not_found');
    const owners=conversation.participants.map(p=>p.userId);
    if(!await this.mayCommunicate(tx,owners[0],owners[1]))return fail(403,'communication_not_allowed');
    return conversation;
  }
  private async archiveDirectory(tx:Tx,owner:string,value:{revision:number;payload:Uint8Array;signature:Uint8Array}){
    const existing=await tx.nativeE2EEDirectoryRevision.findUnique({where:{userId_revision:{userId:owner,revision:value.revision}}});
    if(existing){
      if(!Buffer.from(existing.payload).equals(Buffer.from(value.payload))||!Buffer.from(existing.signature).equals(Buffer.from(value.signature)))return fail(409,'native_directory_history_conflict');
      return;
    }
    if(await tx.nativeE2EEDirectoryRevision.count({where:{userId:owner}})>=4096)return fail(409,'native_directory_history_capacity');
    await tx.nativeE2EEDirectoryRevision.create({data:{userId:owner,revision:value.revision,payload:Buffer.from(value.payload),signature:Buffer.from(value.signature)}});
  }
  async publishDirectory(owner:string,payload:Buffer,signature:Buffer,actor?:NativeActor){
    const next=parseNativeDirectory(payload,signature);
    if(next.owner!==owner)return fail(403,'directory_owner_mismatch');
    return this.transaction(async tx=>{
      if(!await this.mayCommunicate(tx,owner,owner))return fail(403,'account_not_active');
      const row=await tx.nativeE2EEDirectory.findUnique({where:{userId:owner}});
      if(row&&Buffer.from(row.payload).equals(next.payload))return{revision:row.revision,digest:Buffer.from(row.digest)};
      if(row){
        if(!actor||actor.userId!==owner)return fail(401,'active_device_proof_required');
        await this.activeDevice(tx,actor);
      }
      const previous=row?parseNativeDirectory(Buffer.from(row.payload),Buffer.from(row.signature)):null;
      validateDirectoryTransition(previous,next);
      for(const device of next.devices){
        const existing=await tx.nativeE2EEDevice.findUnique({where:{id:nativeUUID(device.id)}});
        if(existing&&existing.userId!==owner)return fail(409,'device_identity_conflict');
      }
      if(row)await this.archiveDirectory(tx,owner,row);
      const data={rootKey:next.rootKey,revision:next.revision,digest:next.digest,payload:next.payload,signature:next.signature};
      await tx.nativeE2EEDirectory.upsert({where:{userId:owner},create:{userId:owner,...data},update:data});
      await this.archiveDirectory(tx,owner,next);
      const revoked:string[]=[];
      for(const device of next.devices){
        const id=nativeUUID(device.id),data={userId:owner,curveKey:device.curveKey,signingKey:device.signingKey,revoked:device.revoked,revision:next.revision};
        await tx.nativeE2EEDevice.upsert({where:{id},create:{id,...data},update:data});
        if(device.revoked)revoked.push(id);
      }
      if(revoked.length){
        await tx.nativeE2EEPrekey.deleteMany({where:{deviceId:{in:revoked}}});
        await tx.nativeE2EEBlob.deleteMany({where:{senderDeviceId:{in:revoked}}});
        await tx.nativeE2EEDeviceCapability.deleteMany({where:{deviceId:{in:revoked}}});
        await tx.nativeE2EEHistoryCapability.deleteMany({where:{deviceId:{in:revoked}}});
        // Keep immutable acceptance digests for active senders. Revocation is
        // cancellation, never a fabricated recipient acknowledgment.
        const at=new Date(this.clock());
        await tx.$executeRaw(Prisma.sql`INSERT INTO "NativeE2EEEnvelopeRevocation" ("recipientDeviceId","messageId","revokedAt")
          SELECT "recipientDeviceId","messageId",${at} FROM "NativeE2EEEnvelope"
          WHERE "recipientDeviceId" IN (${Prisma.join(revoked)}) AND "acknowledgedAt" IS NULL
          ON CONFLICT ("recipientDeviceId","messageId") DO NOTHING`);
        await tx.nativeE2EEEnvelope.updateMany({where:{recipientDeviceId:{in:revoked},acknowledgedAt:null},data:{wire:Buffer.alloc(0)}});
        await tx.$executeRaw(Prisma.sql`UPDATE "NativeE2EEBlob" SET "ciphertext"=${Buffer.alloc(0)},"storedBytes"=0,"clearedAt"=${at}
          WHERE "clearedAt" IS NULL AND ("senderDeviceId","messageId") IN (
            SELECT e."senderDeviceId",e."messageId" FROM "NativeE2EEEnvelope" e JOIN "NativeE2EEEnvelopeRevocation" r
              ON r."recipientDeviceId"=e."recipientDeviceId" AND r."messageId"=e."messageId"
            WHERE e."recipientDeviceId" IN (${Prisma.join(revoked)}))
          AND NOT EXISTS (SELECT 1 FROM "NativeE2EEEnvelope" e LEFT JOIN "NativeE2EEEnvelopeRevocation" r
            ON r."recipientDeviceId"=e."recipientDeviceId" AND r."messageId"=e."messageId"
            WHERE e."senderDeviceId"="NativeE2EEBlob"."senderDeviceId" AND e."messageId"="NativeE2EEBlob"."messageId"
              AND e."acknowledgedAt" IS NULL AND r."recipientDeviceId" IS NULL)`);
        await tx.nativeE2EEEnvelope.deleteMany({where:{senderDeviceId:{in:revoked}}});
        await tx.nativeE2EERequestNonce.deleteMany({where:{deviceId:{in:revoked}}});
      }
      return{revision:next.revision,digest:next.digest};
    });
  }
  async ownDirectory(owner:string){
    if(!await this.mayCommunicate(this.db,owner,owner))return fail(403,'account_not_active');
    const row=await this.db.nativeE2EEDirectory.findUnique({where:{userId:owner}});
    if(!row)return fail(404,'directory_not_found');
    return{payload:Buffer.from(row.payload),signature:Buffer.from(row.signature)};
  }
  async deliveryDirectoryRevision(actor:NativeActor,owner:string,revision:number,messageId:string){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      const envelope=await tx.nativeE2EEEnvelope.findUnique({where:{recipientDeviceId_messageId:{recipientDeviceId:actor.deviceId,messageId}},include:{sender:true,deliveryRevocation:true}});
      if(!envelope||envelope.acknowledgedAt||envelope.sender.revoked||envelope.deliveryRevocation)return fail(404,'native_directory_revision_not_found');
      await this.conversation(tx,envelope.conversationId,actor.userId);
      const expected=owner===actor.userId?envelope.recipientRevision:owner===envelope.sender.userId?envelope.senderRevision:0;
      if(expected!==revision)return fail(404,'native_directory_revision_not_found');
      const current=await tx.nativeE2EEDirectory.findUnique({where:{userId:owner}});
      if(!current||revision>current.revision)return fail(404,'native_directory_revision_not_found');
      const row=revision===current.revision?current:await tx.nativeE2EEDirectoryRevision.findUnique({where:{userId_revision:{userId:owner,revision}}});
      if(!row)return fail(404,'native_directory_revision_not_found');
      const snapshot=parseNativeDirectory(Buffer.from(row.payload),Buffer.from(row.signature));
      if(snapshot.owner!==owner||snapshot.revision!==revision||!snapshot.rootKey.equals(Buffer.from(current.rootKey)))return fail(409,'native_directory_history_conflict');
      return{payload:Buffer.from(row.payload),signature:Buffer.from(row.signature)};
    });
  }
  async authenticate(owner:string,proof:NativeRequestProof,method:string,path:string,payload:Buffer):Promise<NativeActor>{
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(proof.deviceId)||
      !/^[0-9a-f]{32}$/.test(proof.nonce)||!Number.isSafeInteger(proof.timestamp)||Math.abs(this.clock()-proof.timestamp)>300000||
      proof.signature.length!==64||payload.length>4*1024*1024||path.length>1024)return fail(401,'invalid_device_proof');
    const actor={userId:owner,deviceId:proof.deviceId};
    return this.transaction(async tx=>{
      const device=await this.activeDevice(tx,actor);
      if(!verifyDeviceSignature(Buffer.from(device.signingKey),nativeRequestSigningBytes(this.audience,owner,proof,method,path,payload),proof.signature))return fail(401,'invalid_device_proof');
      await tx.nativeE2EERequestNonce.deleteMany({where:{expiresAt:{lt:new Date(this.clock())}}});
      if(await tx.nativeE2EERequestNonce.count({where:{deviceId:proof.deviceId,expiresAt:{gt:new Date(this.clock()+9*60000)}}})>=200)return fail(429,'device_request_limit');
      try{await tx.nativeE2EERequestNonce.create({data:{deviceId:proof.deviceId,nonce:proof.nonce,expiresAt:new Date(this.clock()+10*60000)}});}
      catch(error){if((error as {code?:string})?.code==='P2002')return fail(409,'device_request_replayed');throw error;}
      return actor;
    });
  }
  async directory(actor:NativeActor,owner:string,initial=false){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      if(!await this.mayCommunicate(tx,actor.userId,owner))return fail(404,'directory_not_found');
      if(owner!==actor.userId){
        const contact=(await approvedContacts(tx,actor.userId)).includes(owner);
        const shared=await tx.conversation.count({where:{type:'direct',AND:[{participants:{some:{userId:actor.userId}}},{participants:{some:{userId:owner}}}]}});
        if(!contact&&!shared)return fail(404,'directory_not_found');
      }
      const row=await tx.nativeE2EEDirectory.findUnique({where:{userId:owner}});
      if(!row)return fail(404,'directory_not_found');
      const value=initial&&row.revision!==1?await tx.nativeE2EEDirectoryRevision.findUnique({where:{userId_revision:{userId:owner,revision:1}}}):row;
      if(!value)return fail(404,'native_directory_revision_not_found');
      const snapshot=parseNativeDirectory(Buffer.from(value.payload),Buffer.from(value.signature));
      if(snapshot.owner!==owner||!snapshot.rootKey.equals(Buffer.from(row.rootKey))||(initial&&snapshot.revision!==1))return fail(409,'native_directory_history_conflict');
      return{payload:Buffer.from(value.payload),signature:Buffer.from(value.signature)};
    });
  }
  /** Bounded owner maintenance inside the authenticated operation's transaction.
   * Never retire a claimed prekey, private key, envelope or replay/delivery record.
   */
  private async maintainExpiredOffers(tx:Tx,actor:NativeActor){
    const expired=await tx.nativeE2EEPrekey.findMany({where:{deviceId:actor.deviceId,expiresAt:{lte:new Date(this.clock())},claim:null},take:100,orderBy:{id:'asc'},select:{id:true}});
    if(expired.length)await tx.nativeE2EEPrekey.deleteMany({where:{id:{in:expired.map(k=>k.id)},deviceId:actor.deviceId,expiresAt:{lte:new Date(this.clock())},claim:null}});
    const endpoints=await tx.nativeE2EEMediaEndpoint.findMany({where:{userId:actor.userId,expiresAt:{lte:new Date(this.clock())}},take:100,orderBy:{expiresAt:'asc'},select:{purpose:true,sessionId:true}});
    for(const endpoint of endpoints)await tx.nativeE2EEMediaEndpoint.deleteMany({where:{...endpoint,userId:actor.userId,expiresAt:{lte:new Date(this.clock())}}});
    await this.maintainStagedAttachments(tx,actor);
  }
  private async maintainStagedAttachments(tx:Tx,actor:NativeActor){
    // Unaccepted uploads expire after a day. Retain accepted unread ciphertext;
    // clear completed bodies but retain their digest/ID for exact retries.
    const old=await tx.nativeE2EEBlob.findMany({where:{sender:{userId:actor.userId},createdAt:{lt:new Date(this.clock()-86400000)},clearedAt:null},take:100,orderBy:{createdAt:'asc'},select:{id:true,senderDeviceId:true,messageId:true}});
    for(const blob of old){
      const scope={senderDeviceId:blob.senderDeviceId,messageId:blob.messageId};
      if(!await tx.nativeE2EEEnvelope.count({where:scope}))await tx.nativeE2EEBlob.delete({where:{id:blob.id}});
      else if(!await tx.nativeE2EEEnvelope.count({where:{...scope,acknowledgedAt:null}}))await tx.nativeE2EEBlob.update({where:{id:blob.id},data:{ciphertext:Buffer.alloc(0),storedBytes:0,clearedAt:new Date(this.clock())}});
    }
  }
  async retirePrekeys(actor:NativeActor,publicKeys:Buffer[]){
    if(!publicKeys.length||publicKeys.length>100||publicKeys.some(k=>k.length!==32)||new Set(publicKeys.map(k=>k.toString('hex'))).size!==publicKeys.length)return fail(400,'invalid_prekey_retirement');
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      const pending=await tx.nativeE2EEEnvelope.count({where:{recipientDeviceId:actor.deviceId,acknowledgedAt:null,deliveryRevocation:null}});
      let count=await tx.nativeE2EEPrekeyRetirement.count({where:{deviceId:actor.deviceId}});
      const retired:Buffer[]=[];
      for(const publicKey of publicKeys){
        const id=hash(Buffer.concat([uuidBytes(actor.deviceId),publicKey])).toString('hex');
        if(await tx.nativeE2EEPrekeyRetirement.findUnique({where:{id}})){retired.push(publicKey);continue;}
        // A claim can bootstrap more than one message. Conservatively require
        // the whole addressed inbox drained, not merely its first message ID.
        if(pending)continue;
        const offer=await tx.nativeE2EEPrekey.findUnique({where:{id}});
        if(offer&&offer.expiresAt.getTime()>this.clock())continue;
        if(count>=50000)return fail(429,'prekey_retirement_capacity');
        await tx.nativeE2EEPrekeyRetirement.create({data:{id,deviceId:actor.deviceId,publicKey,retiredAt:new Date(this.clock())}});
        count++;retired.push(publicKey);
      }
      return{version:1,retired};
    });
  }
  async prekeyInventory(actor:NativeActor){
    return this.transaction(async tx=>{
      const device=await this.activeDevice(tx,actor);
      await this.maintainExpiredOffers(tx,actor);
      const counts=await tx.$queryRaw<{available:bigint}[]>(Prisma.sql`
        SELECT COUNT(*) AS available FROM NativeE2EEPrekey p
        WHERE p.deviceId=${actor.deviceId} AND p.directoryRevision=${device.directory.revision}
          AND p.expiresAt>${new Date(this.clock()+3600000)}
          AND NOT EXISTS (SELECT 1 FROM NativeE2EEPrekeyClaim c WHERE c.prekeyId=p.id)
          AND NOT EXISTS (SELECT 1 FROM NativeE2EEPrekeyRetirement r WHERE r.id=p.id)`);
      const available=Number(counts[0].available);
      return{available,directoryRevision:device.directory.revision};
    });
  }
  async publishPrekeys(actor:NativeActor,bundles:NativePrekeyBundle[]){
    if(!bundles.length||bundles.length>100)return fail(400,'invalid_prekeys');
    return this.transaction(async tx=>{
      const device=await this.activeDevice(tx,actor);
      let count=await tx.nativeE2EEPrekey.count({where:{deviceId:actor.deviceId,expiresAt:{gt:new Date(this.clock())}}});
      for(const bundle of bundles){
        if(bundle.publicKey.length!==32||bundle.signature.length!==64||bundle.bindingSignature.length!==64||bundle.directoryRevision!==device.directory.revision||bundle.suite!==NATIVE_BOOTSTRAP_SUITE||
          !Number.isSafeInteger(bundle.expiresAt)||bundle.expiresAt<=this.clock()||bundle.expiresAt>this.clock()+7*86400000)return fail(400,'invalid_prekeys');
        const signing=Buffer.from(JSON.stringify(['OneWay.Native.PublicBootstrap.1',bundle.suite,unpadded(device.curveKey),unpadded(device.signingKey),unpadded(bundle.publicKey)]));
        if(!verifyDeviceSignature(Buffer.from(device.signingKey),signing,bundle.signature))return fail(400,'invalid_prekey_signature');
        if(!verifyDeviceSignature(Buffer.from(device.signingKey),nativePrekeySigningBytes(actor.userId,actor.deviceId,Buffer.from(device.curveKey),Buffer.from(device.signingKey),bundle),bundle.bindingSignature))return fail(400,'invalid_prekey_binding');
        const id=hash(Buffer.concat([uuidBytes(actor.deviceId),bundle.publicKey])).toString('hex');
        if(await tx.nativeE2EEPrekeyRetirement.findUnique({where:{id}}))return fail(409,'prekey_retired');
        const previous=await tx.nativeE2EEPrekey.findUnique({where:{id}});
        if(previous){
          if(previous.expiresAt.getTime()!==bundle.expiresAt||!Buffer.from(previous.signature).equals(bundle.signature)||!Buffer.from(previous.bindingSignature).equals(bundle.bindingSignature))return fail(409,'prekey_retry_conflict');
        }else {
          if(++count>1000)return fail(429,'prekey_inventory_limit');
          await tx.nativeE2EEPrekey.create({data:{id,deviceId:actor.deviceId,publicKey:bundle.publicKey,signature:bundle.signature,bindingSignature:bundle.bindingSignature,directoryRevision:bundle.directoryRevision,suite:bundle.suite,expiresAt:new Date(bundle.expiresAt)}});
        }
      }
      return{accepted:bundles.length};
    });
  }
  async claimPrekey(actor:NativeActor,conversationId:string,recipientDeviceId:string,messageId:string){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const conversation=await this.conversation(tx,conversationId,actor.userId);
      const recipient=await tx.nativeE2EEDevice.findUnique({where:{id:recipientDeviceId}});
      if(!recipient||recipient.revoked||!conversation.participants.some(p=>p.userId===recipient.userId))return fail(404,'device_not_found');
      const key={senderDeviceId:actor.deviceId,recipientDeviceId,messageId};
      const existing=await tx.nativeE2EEPrekeyClaim.findUnique({where:{senderDeviceId_recipientDeviceId_messageId:key},include:{prekey:true}});
      if(existing){if(await tx.nativeE2EEPrekeyRetirement.findUnique({where:{id:existing.prekeyId}}))return fail(409,'prekey_retired');if(existing.conversationId!==conversationId)return fail(409,'prekey_claim_context_mismatch');return existing.prekey;}
      if(await tx.nativeE2EEPrekeyClaim.count({where:{senderDeviceId:actor.deviceId,createdAt:{gt:new Date(this.clock()-3600000)}}})>=2000)return fail(429,'prekey_claim_limit');
      const candidates=await tx.$queryRaw<{id:string}[]>(Prisma.sql`
        SELECT p.id FROM NativeE2EEPrekey p
        WHERE p.deviceId=${recipientDeviceId} AND p.directoryRevision=${recipient.revision}
          AND p.expiresAt>${new Date(this.clock())}
          AND NOT EXISTS (SELECT 1 FROM NativeE2EEPrekeyClaim c WHERE c.prekeyId=p.id)
          AND NOT EXISTS (SELECT 1 FROM NativeE2EEPrekeyRetirement r WHERE r.id=p.id)
        ORDER BY p.id ASC LIMIT 1`);
      const prekey=candidates.length?await tx.nativeE2EEPrekey.findUnique({where:{id:candidates[0].id}}):null;
      if(!prekey)return fail(409,'prekeys_unavailable');
      await tx.nativeE2EEPrekeyClaim.create({data:{...key,conversationId,prekeyId:prekey.id,createdAt:new Date(this.clock())}});
      return prekey;
    });
  }
  async conversationState(actor:NativeActor,conversationId:string){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const conversation=await this.conversation(tx,conversationId,actor.userId);
      const directories=await tx.nativeE2EEDirectory.findMany({where:{userId:{in:conversation.participants.map(p=>p.userId)}}});
      const active=await tx.nativeE2EEDevice.findMany({where:{userId:{in:conversation.participants.map(p=>p.userId)},revoked:false},select:{id:true}});
      const profiles=await tx.nativeE2EEDeviceCapability.findMany({where:{deviceId:{in:active.map(d=>d.id)}}});
      return{attachmentProfiles:profiles.map(p=>({deviceId:p.deviceId,version:p.attachmentVersion})),type:conversation.type,required:conversation.nativeE2EERequired,privacySettingsVersion:conversation.privacySettingsVersion,expirationMode:conversation.expirationMode,expirationDurationSeconds:conversation.expirationDurationSeconds,participants:conversation.participants.map(p=>p.userId),
        directories:directories.map(row=>({owner:row.userId,payload:Buffer.from(row.payload),signature:Buffer.from(row.signature)}))};
    });
  }
  async requireEncryption(actor:NativeActor,conversationId:string,expected:{own:Buffer;peer:Buffer;retentionVersion?:number}){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const conversation=await this.conversation(tx,conversationId,actor.userId);
      if(conversation.expirationMode!=='off'&&(conversation.expirationMode!=='after_read'||expected.retentionVersion!==1||conversation.expirationDurationSeconds===null||conversation.expirationDurationSeconds<0||conversation.expirationDurationSeconds>30*86400))return fail(409,'native_retention_not_supported');
      for(const party of conversation.participants){
        if(!await tx.nativeE2EEDevice.count({where:{userId:party.userId,revoked:false}}))return fail(409,'participant_not_enrolled');
        const directory=await tx.nativeE2EEDirectory.findUnique({where:{userId:party.userId}});
        if(!directory||!Buffer.from(directory.digest).equals(party.userId===actor.userId?expected.own:expected.peer))return fail(409,'recipient_directory_changed');
      }
      await tx.conversation.update({where:{id:conversationId},data:{nativeE2EERequired:true}});
      return{required:true};
    });
  }
  async updateRetention(actor:NativeActor,conversationId:string,settings:{version:number;seconds:number|null}){
    if(!Number.isSafeInteger(settings.version)||settings.version<1||settings.version>2147483646||
      (settings.seconds!==null&&(!Number.isSafeInteger(settings.seconds)||settings.seconds<0||settings.seconds>30*86400)))return fail(400,'invalid_native_retention');
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const conversation=await this.conversation(tx,conversationId,actor.userId);
      if(conversation.type!=='direct'||!conversation.nativeE2EERequired)return fail(409,'native_retention_not_available');
      if(conversation.privacySettingsVersion!==settings.version)return fail(409,'native_retention_changed');
      // Compare-and-set inside the same authorization transaction. No sharing
      // permissions, ciphertext, old message policy, or legacy notices change.
      const updated=await tx.conversation.updateMany({where:{id:conversationId,type:'direct',nativeE2EERequired:true,privacySettingsVersion:settings.version},
        data:{expirationMode:settings.seconds===null?'off':'after_read',expirationDurationSeconds:settings.seconds,privacySettingsVersion:{increment:1}}});
      if(updated.count!==1)return fail(409,'native_retention_changed');
      return{version:settings.version+1,seconds:settings.seconds};
    });
  }
  async registerAttachmentCapability(actor:NativeActor,version:1|2=1){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      await tx.nativeE2EEDeviceCapability.upsert({where:{deviceId:actor.deviceId},create:{deviceId:actor.deviceId,attachmentVersion:version},update:{attachmentVersion:version}});
      return{attachmentVersion:version};
    });
  }
  async registerHistoryCapability(actor:NativeActor){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      await tx.nativeE2EEHistoryCapability.upsert({where:{deviceId:actor.deviceId},create:{deviceId:actor.deviceId,version:1},update:{version:1}});
      return{version:1};
    });
  }
  private async enqueueDirectory(tx:Tx,current:{userId:string;revision:number;payload:Uint8Array;signature:Uint8Array},revision:number){
    const latest=parseNativeDirectory(Buffer.from(current.payload),Buffer.from(current.signature));
    if(latest.owner!==current.userId||latest.revision!==current.revision)return fail(409,'native_directory_history_conflict');
    if(revision>latest.revision)return fail(409,'recipient_directory_changed');
    if(revision===latest.revision)return latest;
    const row=await tx.nativeE2EEDirectoryRevision.findUnique({where:{userId_revision:{userId:current.userId,revision}}});
    if(!row)return fail(409,'native_directory_history_missing');
    const original=parseNativeDirectory(Buffer.from(row.payload),Buffer.from(row.signature));
    if(original.owner!==latest.owner||original.revision!==revision||!original.rootKey.equals(latest.rootKey))return fail(409,'native_directory_history_conflict');
    for(const old of original.devices){
      const present=latest.devices.find(d=>d.id.equals(old.id));
      if(!present||!present.curveKey.equals(old.curveKey)||!present.signingKey.equals(old.signingKey)||(old.revoked&&!present.revoked))return fail(409,'native_directory_history_conflict');
    }
    return original;
  }
  async uploadAttachment(actor:NativeActor,value:{id:string;conversationId:string;messageId:string;byteCount:number;wireDigest:Buffer;ciphertext:Buffer}){
    if([value.id,value.conversationId,value.messageId].includes('00000000-0000-0000-0000-000000000000')||!Number.isSafeInteger(value.byteCount)||value.byteCount<29||value.byteCount>NATIVE_ATTACHMENT_MAX_BYTES||value.ciphertext.length!==value.byteCount||value.wireDigest.length!==32||!hash(value.ciphertext).equals(value.wireDigest))return fail(400,'invalid_native_attachment');
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const conversation=await this.conversation(tx,value.conversationId,actor.userId);
      if(conversation.type!=='direct'||!conversation.nativeE2EERequired)return fail(409,'encrypted_conversation_not_enabled');
      const capability=await tx.nativeE2EEDeviceCapability.findUnique({where:{deviceId:actor.deviceId}});
      if(!capability||![1,2].includes(capability.attachmentVersion)||(value.byteCount>5*1024*1024+28&&capability.attachmentVersion!==2))return fail(409,'native_attachment_client_update_required');
      const previous=await tx.nativeE2EEBlob.findUnique({where:{id:value.id},select:{senderDeviceId:true,conversationId:true,messageId:true,byteCount:true,wireDigest:true,clearedAt:true}});
      if(previous){
        if(previous.senderDeviceId!==actor.deviceId||previous.conversationId!==value.conversationId||previous.messageId!==value.messageId||previous.byteCount!==value.byteCount||!Buffer.from(previous.wireDigest).equals(value.wireDigest))return fail(409,'native_attachment_conflict');
        return{accepted:true,cleared:previous.clearedAt!==null};
      }
      if(await tx.nativeE2EEEnvelope.count({where:{senderDeviceId:actor.deviceId,messageId:value.messageId}}))return fail(409,'native_attachment_message_committed');
      await this.maintainStagedAttachments(tx,actor);
      const usage=await tx.nativeE2EEBlob.aggregate({where:{sender:{userId:actor.userId}},_sum:{storedBytes:true},_count:true});
      if((usage._sum.storedBytes||0)+value.byteCount>ATTACHMENT_QUOTA||usage._count>=10000)return fail(429,'native_attachment_quota');
      await tx.nativeE2EEBlob.create({data:{...value,senderDeviceId:actor.deviceId,storedBytes:value.byteCount,createdAt:new Date(this.clock())}});
      return{accepted:true,cleared:false};
    });
  }
  async attachment(actor:NativeActor,id:string){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);const blob=await tx.nativeE2EEBlob.findUnique({where:{id}});
      if(!blob||blob.clearedAt||blob.ciphertext.length!==blob.byteCount)return fail(404,'native_attachment_not_found');
      await this.conversation(tx,blob.conversationId,actor.userId);
      if(blob.senderDeviceId!==actor.deviceId){
        const envelope=await tx.nativeE2EEEnvelope.findUnique({where:{recipientDeviceId_messageId:{recipientDeviceId:actor.deviceId,messageId:blob.messageId}},include:{deliveryRevocation:true}});
        if(!envelope||envelope.deliveryRevocation||envelope.senderDeviceId!==blob.senderDeviceId||envelope.conversationId!==blob.conversationId||envelope.acknowledgedAt||!parseNativeEnvelope(Buffer.from(envelope.wire)).attachmentLocators.includes(id))return fail(404,'native_attachment_not_found');
      }
      return blob;
    });
  }
  private deliverySummary(actor:NativeActor,rows:{acknowledgedAt:Date|null;deliveryRevocation:{revokedAt:Date}|null;recipient:{userId:string}}[]){
    const result={acknowledged:0,pending:0,canceled:0,peer:{acknowledged:0,pending:0,canceled:0}};
    for(const row of rows){
      if(row.acknowledgedAt&&row.deliveryRevocation)return fail(409,'native_delivery_state_conflict');
      const state=row.acknowledgedAt?'acknowledged':row.deliveryRevocation?'canceled':'pending';
      result[state]++;if(row.recipient.userId!==actor.userId)result.peer[state]++;
    }
    if(result.peer.acknowledged+result.peer.pending+result.peer.canceled===0)return fail(409,'native_delivery_state_conflict');
    return result;
  }
  async enqueue(actor:NativeActor,wires:Buffer[],media?:{session:NativeMediaSession;context:Buffer}){
    if(!wires.length||wires.length>63||wires.reduce((n,b)=>n+b.length,0)>4*1024*1024)return fail(400,'invalid_envelope_batch');
    const envelopes=wires.map(parseNativeEnvelope),first=envelopes[0];
    if(envelopes.some(e=>e.messageId!==first.messageId||e.conversationId!==first.conversationId||e.senderUserId!==actor.userId||e.senderDeviceId!==actor.deviceId||e.senderRevision!==first.senderRevision||e.contentType!==first.contentType||e.createdAt!==first.createdAt))return fail(400,'envelope_batch_mismatch');
    const recipients=envelopes.map(e=>e.recipientDeviceId);
    if(new Set(recipients).size!==recipients.length)return fail(400,'duplicate_recipient');
    if(new Set(envelopes.map(e=>hash(e.ciphertext).toString('hex'))).size!==envelopes.length)return fail(400,'copied_device_ciphertext');
    return this.transaction(async tx=>{
      const sender=await this.activeDevice(tx,actor),conversation=await this.conversation(tx,first.conversationId,actor.userId);
      if(!conversation.nativeE2EERequired)return fail(409,'encrypted_conversation_not_enabled');
      if(conversation.type==='native_control'&&first.contentType!==4)return fail(403,'native_control_text_forbidden');
      let mediaDevices:string[]|undefined;
      if(conversation.type==='native_control'){
        if(!media)return fail(409,'native_media_context_required');
        this.validateMediaSession(actor,media.session);
        const selected=await this.selectedMediaEndpoints(tx,actor,media.session);
        const epoch=await tx.nativeE2EEMediaEpoch.findFirst({where:{purpose:media.session.purpose,sessionId:media.session.id},orderBy:{generation:'desc'}});
        if(!epoch||epoch.rotationRequested||epoch.conversationId!==first.conversationId||!Buffer.from(epoch.context).equals(media.context))return fail(409,'native_media_context_changed');
        const fields=decodeCanonicalCBOR(media.context) as Map<number,CborValue>;
        if(!(fields instanceof Map)||Number(fields.get(7))<=this.clock())return fail(409,'native_media_context_expired');
        const bound=fields.get(8) as CborValue[][];
        if(!Array.isArray(bound)||bound.length!==2||selected.some(e=>!bound.some(pair=>Buffer.isBuffer(pair[0])&&pair[0].equals(uuidBytes(e.deviceId))&&Buffer.isBuffer(pair[1])&&pair[1].equals(Buffer.from(e.device.directory.digest)))))return fail(409,'native_media_context_changed');
        mediaDevices=selected.filter(e=>e.deviceId!==actor.deviceId).map(e=>e.deviceId);
      }else if(media)return fail(403,'native_media_control_required');
      if(conversation.type==='direct'&&![1,2,3,6].includes(first.contentType))return fail(403,'native_content_not_supported');
      if(conversation.expirationMode!=='off'&&first.contentType===1)return fail(409,'native_retention_payload_required');
      const previous=await tx.nativeE2EEEnvelope.findMany({where:{senderDeviceId:actor.deviceId,messageId:first.messageId},include:{deliveryRevocation:true,recipient:{select:{userId:true}}}});
      if(previous.length){
        if(previous.length!==envelopes.length||previous.some(row=>row.conversationId!==first.conversationId||!conversation.participants.some(p=>p.userId===row.recipient.userId)||!envelopes.some(e=>e.recipientDeviceId===row.recipientDeviceId&&e.wireDigest.equals(Buffer.from(row.wireDigest)))))return fail(409,'message_retry_conflict');
        return{accepted:previous.length,retry:true,messageId:first.messageId,delivery:this.deliverySummary(actor,previous)};
      }
      if(first.contentType===2){
        const id=first.attachmentLocators[0],blob=await tx.nativeE2EEBlob.findUnique({where:{id},select:{senderDeviceId:true,conversationId:true,messageId:true,clearedAt:true,storedBytes:true,byteCount:true}});
        if(!blob||blob.senderDeviceId!==actor.deviceId||blob.conversationId!==first.conversationId||blob.messageId!==first.messageId||blob.clearedAt||blob.storedBytes!==blob.byteCount||envelopes.some(e=>e.attachmentLocators[0]!==id))return fail(409,'native_attachment_not_ready');
      }
      const devices=await tx.nativeE2EEDevice.findMany({where:{userId:{in:conversation.participants.map(p=>p.userId)},revoked:false,id:mediaDevices?{in:mediaDevices}:{not:actor.deviceId}},include:{directory:true}});
      if(!devices.some(device=>device.userId!==actor.userId)||devices.length!==recipients.length||devices.some(device=>!recipients.includes(device.id)))return fail(409,'recipient_directory_changed');
      if(first.contentType===2){
        const profiles=await tx.nativeE2EEDeviceCapability.findMany({where:{deviceId:{in:[actor.deviceId,...recipients]},attachmentVersion:{in:[1,2]}}});
        const blob=await tx.nativeE2EEBlob.findUniqueOrThrow({where:{id:first.attachmentLocators[0]},select:{byteCount:true}});
        if(blob.byteCount>5*1024*1024+28&&profiles.some(p=>p.attachmentVersion!==2))return fail(409,'native_attachment_client_update_required');
        if(profiles.length!==recipients.length+1)return fail(409,'native_attachment_client_update_required');
      }
      const historical=envelopes.some(e=>e.senderRevision!==sender.directory.revision||e.recipientRevision!==devices.find(d=>d.id===e.recipientDeviceId)!.directory.revision);
      const originalDirectories=new Map<string,Awaited<ReturnType<NativeE2EERelay['enqueueDirectory']>>>();
      if(historical){
        if(media)return fail(409,'native_media_context_changed');
        const capable=await tx.nativeE2EEHistoryCapability.count({where:{deviceId:{in:[actor.deviceId,...recipients]},version:1}});
        if(capable!==recipients.length+1)return fail(409,'native_history_client_update_required');
        originalDirectories.set(actor.userId,await this.enqueueDirectory(tx,sender.directory,first.senderRevision));
        for(const envelope of envelopes){
          const target=devices.find(d=>d.id===envelope.recipientDeviceId)!;
          if(envelope.recipientUserId!==target.userId)return fail(409,'recipient_directory_changed');
          const previous=originalDirectories.get(target.userId);
          if(previous&&previous.revision!==envelope.recipientRevision)return fail(409,'recipient_directory_changed');
          if(!previous)originalDirectories.set(target.userId,await this.enqueueDirectory(tx,target.directory,envelope.recipientRevision));
        }
        if(originalDirectories.size!==2)return fail(409,'recipient_directory_changed');
        const originalTargets=[...originalDirectories.values()].flatMap(d=>d.devices.filter(device=>!device.revoked&&nativeUUID(device.id)!==actor.deviceId).map(device=>nativeUUID(device.id)));
        if(originalTargets.length!==recipients.length||new Set(originalTargets).size!==recipients.length||originalTargets.some(id=>!recipients.includes(id)))return fail(409,'recipient_directory_changed');
      }
      for(const envelope of envelopes){
        const target=devices.find(d=>d.id===envelope.recipientDeviceId)!;
        if(envelope.recipientUserId!==target.userId)return fail(409,'recipient_directory_changed');
        if(historical){
          const originalSender=originalDirectories.get(actor.userId)!.devices.find(d=>nativeUUID(d.id)===actor.deviceId);
          const originalTarget=originalDirectories.get(target.userId)!.devices.find(d=>nativeUUID(d.id)===target.id);
          if(!originalSender||originalSender.revoked||!originalSender.signingKey.equals(Buffer.from(sender.signingKey))||!originalSender.curveKey.equals(Buffer.from(sender.curveKey))||
             !originalTarget||originalTarget.revoked||!originalTarget.signingKey.equals(Buffer.from(target.signingKey))||!originalTarget.curveKey.equals(Buffer.from(target.curveKey)))return fail(409,'recipient_directory_changed');
        }
        if(!authenticateNativeEnvelope(envelope,Buffer.from(sender.signingKey)))return fail(400,'invalid_envelope_signature');
        if(envelope.createdAt>this.clock()+300000||envelope.createdAt<this.clock()-7*86400000)return fail(400,'invalid_message_time');
        if(envelope.messageType===0){
          const claim=await tx.nativeE2EEPrekeyClaim.findUnique({where:{senderDeviceId_recipientDeviceId_messageId:{senderDeviceId:actor.deviceId,recipientDeviceId:target.id,messageId:envelope.claimMessageId}},include:{prekey:true}});
          if(!claim||claim.conversationId!==envelope.conversationId||claim.prekey.directoryRevision!==envelope.recipientRevision)return fail(409,'prekey_claim_required');
          if(await tx.nativeE2EEPrekeyRetirement.findUnique({where:{id:claim.prekeyId}}))return fail(409,'prekey_retired');
          if(claim.prekey.expiresAt.getTime()<=this.clock())return fail(409,'prekey_expired');
        }else if(envelope.claimMessageId!==zeroUUID)return fail(400,'invalid_claim_context');
        await tx.nativeE2EEEnvelope.create({data:{recipientDeviceId:target.id,messageId:envelope.messageId,senderDeviceId:actor.deviceId,replayId:envelope.replayId,
          conversationId:envelope.conversationId,senderRevision:envelope.senderRevision,recipientRevision:envelope.recipientRevision,wire:envelope.wire,wireDigest:envelope.wireDigest,createdAt:new Date(this.clock())}});
      }
      await tx.conversation.update({where:{id:first.conversationId},data:{updatedAt:new Date(this.clock())}});
      return{accepted:envelopes.length,retry:false,messageId:first.messageId,delivery:this.deliverySummary(actor,devices.map(device=>({acknowledgedAt:null,deliveryRevocation:null,recipient:{userId:device.userId}})))};
    });
  }
  async pending(actor:NativeActor){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      const rows=await tx.nativeE2EEEnvelope.findMany({where:{recipientDeviceId:actor.deviceId,acknowledgedAt:null,deliveryRevocation:null},orderBy:[{createdAt:'asc'},{messageId:'asc'}],take:100,include:{sender:true}});
      const result:Buffer[]=[];
      for(const row of rows){
        if(!row.sender.revoked&&this.ownerAllowed(row.sender.userId)&&await this.mayCommunicate(tx,actor.userId,row.sender.userId)){
          try{await this.conversation(tx,row.conversationId,actor.userId);result.push(Buffer.from(row.wire));}
          catch(error){if(!(error instanceof NativeRelayError)||![403,404].includes(error.status))throw error;}
        }
      }
      if(!this.ownerAllowed(actor.userId))return fail(503,'native_account_test_not_admitted');
      return result;
    });
  }
  /** Read-only keyset pagination. Held/blocked packets are never acknowledged
   * just to advance the cursor. Media controls have their own queue lane. */
  async pendingPage(actor:NativeActor,lane:'text'|'media',after?:string){
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      const type=lane==='media'?'native_control':'direct';
      const anchor=after?await tx.nativeE2EEEnvelope.findUnique({where:{recipientDeviceId_messageId:{recipientDeviceId:actor.deviceId,messageId:after}},include:{conversation:{select:{type:true}}}}):null;
      if(after&&(!anchor||anchor.conversation.type!==type))return fail(404,'inbox_cursor_not_found');
      const where:Prisma.NativeE2EEEnvelopeWhereInput={recipientDeviceId:actor.deviceId,acknowledgedAt:null,deliveryRevocation:null,
        sender:{revoked:false},conversation:{type},
        ...(anchor?{OR:[{createdAt:{gt:anchor.createdAt}},{createdAt:anchor.createdAt,messageId:{gt:anchor.messageId}}]}:{})};
      const rows=await tx.nativeE2EEEnvelope.findMany({where,orderBy:[{createdAt:'asc'},{messageId:'asc'}],take:25,include:{sender:true}});
      const entries:{messageId:string;wire:Buffer}[]=[],allowed=new Map<string,boolean>(),conversations=new Map<string,boolean>();
      for(const row of rows){
        if(!this.ownerAllowed(row.sender.userId))continue;
        if(!allowed.has(row.sender.userId))allowed.set(row.sender.userId,await this.mayCommunicate(tx,actor.userId,row.sender.userId));
        if(!allowed.get(row.sender.userId))continue;
        if(!conversations.has(row.conversationId)){
          try{await this.conversation(tx,row.conversationId,actor.userId);conversations.set(row.conversationId,true);}
          catch(error){if(!(error instanceof NativeRelayError)||![403,404].includes(error.status))throw error;conversations.set(row.conversationId,false);}
        }
        if(conversations.get(row.conversationId))entries.push({messageId:row.messageId,wire:Buffer.from(row.wire)});
      }
      if(!this.ownerAllowed(actor.userId))return fail(503,'native_account_test_not_admitted');
      return{entries,next:rows.length===25?rows[rows.length-1].messageId:null};
    });
  }
  private validateMediaSession(actor:NativeActor,session:NativeMediaSession){
    if(!session.participants.every(owner=>this.ownerAllowed(owner))||!session.active||!session.accepted||session.participants.length!==2||new Set(session.participants).size!==2||
      !session.participants.includes(actor.userId)||!session.participants.includes(session.initiator)||
      !session.participants.every(p=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p)&&p!==zeroUUID)||
      !Number.isSafeInteger(session.expiresAt)||session.expiresAt<=this.clock())return fail(409,'native_media_session_not_ready');
  }
  async registerMediaEndpoint(actor:NativeActor,session:NativeMediaSession){
    this.validateMediaSession(actor,session);
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      if(!await this.mayCommunicate(tx,actor.userId,session.participants.find(p=>p!==actor.userId)!))return fail(403,'communication_not_allowed');
      const key={purpose:session.purpose,sessionId:session.id,userId:actor.userId};
      const previous=await tx.nativeE2EEMediaEndpoint.findUnique({where:{purpose_sessionId_userId:key}});
      if(previous){
        if(previous.deviceId!==actor.deviceId)return fail(409,'native_media_endpoint_already_selected');
        if(previous.expiresAt.getTime()!==session.expiresAt)return fail(409,'native_media_session_changed');
      }else{
        await tx.nativeE2EEMediaEndpoint.deleteMany({where:{userId:actor.userId,expiresAt:{lt:new Date(this.clock())}}});
        if(await tx.nativeE2EEMediaEndpoint.count({where:{userId:actor.userId}})>=1000)return fail(429,'native_media_endpoint_capacity');
        await tx.nativeE2EEMediaEndpoint.create({data:{...key,deviceId:actor.deviceId,expiresAt:new Date(session.expiresAt)}});
      }
      return{endpointVersion:1,deviceId:actor.deviceId,expiresAt:session.expiresAt};
    });
  }
  private async selectedMediaEndpoints(tx:Tx,actor:NativeActor,session:NativeMediaSession,required=true){
    const selected=await tx.nativeE2EEMediaEndpoint.findMany({where:{purpose:session.purpose,sessionId:session.id},include:{device:{include:{directory:true}}}});
    if(selected.some(e=>!session.participants.includes(e.userId))||(required&&(selected.length!==2||session.participants.some(owner=>!selected.some(e=>e.userId===owner)))))return fail(409,'native_media_endpoints_required');
    if(selected.some(e=>e.device.userId!==e.userId||e.device.revoked||e.expiresAt.getTime()!==session.expiresAt))return fail(403,'native_media_endpoint_not_active');
    if(!selected.some(e=>e.userId===actor.userId&&e.deviceId===actor.deviceId))return fail(403,'native_media_wrong_endpoint');
    return selected;
  }
  async mediaState(actor:NativeActor,session:NativeMediaSession,attemptId?:string,requestRotation?:number){
    this.validateMediaSession(actor,session);
    return this.transaction(async tx=>{
      const local=await this.activeDevice(tx,actor);
      const peer=session.participants.find(p=>p!==actor.userId)!;
      if(!await this.mayCommunicate(tx,actor.userId,peer))return fail(403,'communication_not_allowed');
      const rows=await tx.nativeE2EEDirectory.findMany({where:{userId:{in:session.participants}},include:{devices:{where:{revoked:false}}}});
      const scope={purpose:session.purpose,sessionId:session.id};
      let row=await tx.nativeE2EEMediaEpoch.findFirst({where:scope,orderBy:{generation:'desc'}});
      const selected=await this.selectedMediaEndpoints(tx,actor,session,Boolean(attemptId||row));
      if(rows.length!==2)return fail(409,'native_media_endpoints_required');
      const initiator=selected.find(e=>e.userId===session.initiator)!;
      if(attemptId){
        if(actor.userId!==session.initiator)return fail(403,'native_media_initiator_required');
        const previous=await tx.nativeE2EEMediaEpoch.findUnique({where:{purpose_sessionId_attemptId:{...scope,attemptId}}});
        if(previous){if(previous.generation!==row?.generation)return fail(409,'native_media_attempt_superseded');}
        else{
          const generation=(row?.generation||0)+1;
          if(generation>100)return fail(429,'native_media_rotation_limit');
          const participants=[...session.participants].sort();
          const channel=await tx.nativeE2EEControlChannel.upsert({where:{pairKey:participants.join('|')},update:{},
            create:{pairKey:participants.join('|'),conversation:{create:{type:'native_control',nativeE2EERequired:true,expirationMode:'off',participants:{create:participants.map(userId=>({userId}))}}}},include:{conversation:{include:{participants:true}}}});
          const conversation=channel.conversation;
          if(conversation.type!=='native_control'||!conversation.nativeE2EERequired||conversation.participants.length!==2||
             conversation.participants.some(p=>!participants.includes(p.userId)))return fail(409,'native_control_channel_conflict');
          const context=encodeCanonicalCBOR(new Map<number,CborValue>([[1,'OneWay.NativeCallContext.2'],[2,uuidBytes(session.id)],[3,session.roomName],
            [4,uuidBytes(initiator.deviceId)],[5,generation],[6,generation],[7,Math.min(this.clock()+3000000,session.expiresAt)],
            [8,selected.map(e=>[uuidBytes(e.deviceId),Buffer.from(e.device.directory.digest)] as CborValue[]).sort((a,b)=>Buffer.compare(a[0] as Buffer,b[0] as Buffer))],[9,session.purpose]]));
          row=await tx.nativeE2EEMediaEpoch.create({data:{...scope,generation,attemptId,conversationId:conversation.id,context}});
        }
      }
      if(row&&requestRotation===row.generation){row=await tx.nativeE2EEMediaEpoch.update({where:{purpose_sessionId_generation:{...scope,generation:row.generation}},data:{rotationRequested:true}});}
      return{rotationRequested:row?.rotationRequested||false,purpose:session.purpose,sessionId:session.id,roomName:session.roomName,initiator:session.initiator,participants:session.participants,
        accepted:session.accepted,active:session.active,observedAt:this.clock(),conversationId:row?.conversationId||null,context:row?Buffer.from(row.context):null,
        directories:rows.map(r=>({owner:r.userId,payload:Buffer.from(r.payload),signature:Buffer.from(r.signature)}))};
    });
  }
  async acknowledge(actor:NativeActor,ids:string[]){
    if(!ids.length||ids.length>100||new Set(ids).size!==ids.length)return fail(400,'invalid_acknowledgements');
    return this.transaction(async tx=>{
      await this.activeDevice(tx,actor);
      const count=await tx.nativeE2EEEnvelope.count({where:{recipientDeviceId:actor.deviceId,messageId:{in:ids},deliveryRevocation:null}});
      if(count!==ids.length)return fail(404,'envelope_not_found');
      const received=await tx.nativeE2EEEnvelope.findMany({where:{recipientDeviceId:actor.deviceId,messageId:{in:ids},deliveryRevocation:null},select:{senderDeviceId:true,messageId:true}});
      await tx.nativeE2EEEnvelope.updateMany({where:{recipientDeviceId:actor.deviceId,messageId:{in:ids},acknowledgedAt:null,deliveryRevocation:null},data:{acknowledgedAt:new Date(this.clock()),wire:Buffer.alloc(0)}});
      const files=await tx.nativeE2EEBlob.findMany({where:{OR:received,clearedAt:null},select:{id:true,senderDeviceId:true,messageId:true}});
      for(const file of files)if(!await tx.nativeE2EEEnvelope.count({where:{senderDeviceId:file.senderDeviceId,messageId:file.messageId,acknowledgedAt:null,deliveryRevocation:null}}))
        await tx.nativeE2EEBlob.updateMany({where:{id:file.id,clearedAt:null},data:{ciphertext:Buffer.alloc(0),storedBytes:0,clearedAt:new Date(this.clock())}});
      return{acknowledged:ids.length};
    });
  }
}
