// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import express,{Request,RequestHandler} from 'express';
import type {NativeAccountTestAdmission} from '../services/security/NativeAccountTestAdmission';
import type {NativeOwnerPairAdmission} from '../services/security/NativeOwnerPairAdmission';
import {PrismaClient} from '@prisma/client';
import {z} from 'zod';
import {CborValue,encodeCanonicalCBOR} from '../services/security/DeterministicCBOR';
import {NativeE2EERelay,NativeRelayError,NativeRequestProof,NativePrekeyBundle,NATIVE_BOOTSTRAP_SUITE,NATIVE_ATTACHMENT_MAX_BYTES} from '../services/security/NativeE2EERelay';
import type {NativeMediaLookup} from '../services/security/NativeMediaSessions';
import {parseNativeEnvelope} from '../services/security/NativeEnvelope';

const uuid=z.string().uuid().transform(s=>s.toLowerCase());
const encoded=z.string().min(1).max(200000);
const publishDirectory=z.object({payload:encoded,signature:encoded}).strict();
const publishPrekeys=z.object({bundles:z.array(z.object({publicKey:encoded,signature:encoded,bindingSignature:encoded,directoryRevision:z.number().int().min(1).max(2147483647),suite:z.literal(NATIVE_BOOTSTRAP_SUITE),expiresAt:z.number().int().nonnegative()}).strict()).min(1).max(100)}).strict();
const claim=z.object({conversationId:uuid,recipientDeviceId:uuid,messageId:uuid}).strict();
const requireEncryption=z.object({ownDirectoryDigest:encoded,peerDirectoryDigest:encoded,retentionVersion:z.literal(1).optional()}).strict();
const batch=z.object({envelopes:z.array(encoded).min(1).max(63)}).strict();
const acknowledgements=z.object({messageIds:z.array(uuid).min(1).max(100)}).strict();
const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64');
const uuidBytes=(id:string)=>Buffer.from(id.replace(/-/g,''),'hex');
export function decodeNativeBase64(text:string,length?:number,max=4*1024*1024):Buffer {
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(text))throw new NativeRelayError(400,'invalid_encoding');
  const bytes=Buffer.from(text,'base64');
  if(bytes.length>max||(length!==undefined&&bytes.length!==length)||b64(bytes).replace(/=+$/,'')!==text.replace(/=+$/,''))throw new NativeRelayError(400,'invalid_encoding');
  return bytes;
}
export function nativePrekeysRequestPayload(bundles:NativePrekeyBundle[]):Buffer {
  return encodeCanonicalCBOR(bundles.map(b=>new Map<number,CborValue>([[1,b.publicKey],[2,b.signature],[3,b.bindingSignature],[4,b.directoryRevision],[5,b.expiresAt],[6,1]])));
}

/** Rehearsal cannot authorize production. Production uses separate verified release evidence.
 * A rehearsal needs an explicit non-production flag and a local SQLite DB. */
export function nativeE2EERehearsalAllowed(env:NodeJS.ProcessEnv=process.env):boolean {
  return ['development','test'].includes(env.NODE_ENV||'')&&env.ONEWAY_NATIVE_E2EE_REHEARSAL==='true'&&
    Boolean(env.DATABASE_URL?.startsWith('file:'))&&Boolean(env.ONEWAY_NATIVE_E2EE_AUDIENCE?.trim());
}
export function nativeE2EERouter(deps:{db:PrismaClient;authenticate:RequestHandler;audience:string;enabled:()=>boolean;clock?:()=>number;
  production?:()=>boolean;
  accountTest?:()=>NativeAccountTestAdmission|null;
  ownerPairTest?:()=>NativeOwnerPairAdmission|null;
  mediaSession?:NativeMediaLookup;
  onQueued?:(event:{userId:string;conversationId:string;messageId:string})=>Promise<void>}):express.Router {
  const router=express.Router();
  const admitted=(owner:string)=>{
    if(Boolean(deps.production?.())||deps.enabled())return true;
    // A selected owner pair must not combine with an older development pair
    // into a larger union of accounts. The relay checks both participants.
    const pair=deps.ownerPairTest?.();
    return pair?pair.users.includes(owner):Boolean(deps.accountTest?.()?.users.includes(owner));
  };
  const relay=new NativeE2EERelay(deps.db,deps.audience,deps.clock,admitted);
  router.use((_req,res,next)=>{res.set('Cache-Control','private, no-store, max-age=0');next();});
  router.get('/status',(req,res,next)=>{
    const sendStatus=(pair:NativeOwnerPairAdmission|null=null)=>{
      const globallyReleased=Boolean(deps.production?.()),rehearsal=deps.enabled();
      // The transport and encryption suite are the existing production ones.
      // A scoped rollout is an owner testing decision, never an audit claim.
      const production=globallyReleased||pair!==null;
      return res.json({protocolVersion:1,suite:NATIVE_BOOTSTRAP_SUITE,enabled:production||rehearsal,
        stage:production?'production':rehearsal?'rehearsal':'security_review_required',postQuantum:false,
        retainedTextVersion:1,pagedInboxVersion:1,retentionSettingsVersion:1,attachmentBlobVersion:1,attachmentChatVersion:1,directoryHistoryVersion:1,historicalEnqueueVersion:1,deliveryStateVersion:1,directoryUpdateProofVersion:1,mediaEndpointVersion:1,prekeyRetirementVersion:1,
        // These versions describe the existing signed directory update and
        // read-back contract. A pair test does not grant device-link access.
        ...(globallyReleased?{deviceManagementVersion:1,deviceLinkVersion:1}:{}),
        ...(pair&&!globallyReleased?{activation:{kind:'owner-approved-pair-test',expiresAt:pair.expiresAt,independentReviewClaimed:false}}:{})});
    };
    // Preserve the anonymous/global status and authenticate before deciding
    // whether this caller belongs to the explicitly selected test pair.
    if(Boolean(deps.production?.())||deps.enabled()||!deps.ownerPairTest?.()||!req.get('authorization')){sendStatus();return;}
    const sendAuthenticatedStatus=async()=>{
      const owner=(req as Request&{userId?:string}).userId,pair=deps.ownerPairTest?.();
      if(!owner||!pair?.users.includes(owner)){sendStatus();return;}
      let active:number;
      try{active=await deps.db.user.count({where:{id:owner,accountStatus:'active',loginDisabledAt:null,publicProfileHiddenAt:null}});}
      catch{res.status(503).json({error:'native_e2ee_readiness_unavailable'});return;}
      if(active!==1){res.status(403).json({error:'account_not_active'});return;}
      // Re-evaluate the window after the awaited account lookup.
      const current=deps.ownerPairTest?.();
      sendStatus(current?.users.includes(owner)?current:null);
    };
    try{
      const result=deps.authenticate(req,res,error=>{
        if(error){next(error);return;}
        void sendAuthenticatedStatus().catch(next);
      });
      if(result&&typeof(result as Promise<unknown>).catch==='function')void(result as Promise<unknown>).catch(next);
    }catch(error){next(error);}
  });
  router.use(deps.authenticate);
  router.get('/account-test/status',(req,res)=>{
    if(deps.ownerPairTest?.()){res.status(503).json({error:'native_account_test_not_admitted'});return;}
    const owner=(req as Request&{userId?:string}).userId,policy=deps.accountTest?.();
    if(!owner||!policy||!policy.users.includes(owner)){res.status(503).json({error:'native_account_test_not_admitted'});return;}
    res.json({protocolVersion:1,suite:NATIVE_BOOTSTRAP_SUITE,enabled:true,stage:'account_test',postQuantum:false,
      retainedTextVersion:1,pagedInboxVersion:1,retentionSettingsVersion:1,attachmentBlobVersion:1,attachmentChatVersion:1,
      directoryHistoryVersion:1,historicalEnqueueVersion:1,deliveryStateVersion:1,directoryUpdateProofVersion:1,mediaEndpointVersion:1,prekeyRetirementVersion:1,
      accountTest:{version:1,ownerId:owner,expiresAt:policy.expiresAt,sourceCommit:policy.sourceCommit}});
  });
  router.use((req,res,next)=>{
    if(['GET','HEAD'].includes(req.method)&&req.body&&Object.keys(req.body).length){res.status(400).json({error:'unexpected_request_body'});return;}
    next();
  });
  router.use((req,res,next)=>{if(!admitted((req as Request&{userId?:string}).userId||'')){res.status(503).json({error:'native_e2ee_security_review_required'});return;}next();});
  const owner=(req:Request)=>{const value=(req as Request&{userId?:string}).userId;if(!value)throw new NativeRelayError(401,'authentication_required');return value;};
  const wrap=(handler:(req:Request,res:express.Response)=>Promise<unknown>):RequestHandler=>(req,res)=>{
    handler(req,res).catch(error=>{
      if(error instanceof NativeRelayError){res.status(error.status).json({error:error.code});return;}
      if(error instanceof z.ZodError||['invalid_canonical_cbor','invalid_native_envelope','invalid_signed_device_directory'].includes(error?.message)){
        res.status(400).json({error:'invalid_encrypted_request'});return;
      }
      if(error?.code==='P2002'){res.status(409).json({error:'encrypted_request_conflict'});return;}
      res.status(503).json({error:'encrypted_delivery_unavailable'});
    });
  };
  const authenticate=(req:Request,payload:Buffer)=>{
    const proof:NativeRequestProof={deviceId:req.get('x-oneway-device-id')||'',nonce:req.get('x-oneway-request-nonce')||'',
      timestamp:Number(req.get('x-oneway-request-time')),signature:decodeNativeBase64(req.get('x-oneway-device-signature')||'',64)};
    return relay.authenticate(owner(req),proof,req.method,req.originalUrl,payload);
  };
  const noQuery=(req:Request)=>{z.object({}).strict().parse(req.query);};
  router.get('/directory',wrap(async(req,res)=>{
    noQuery(req);const directory=await relay.ownDirectory(owner(req));res.json({payload:b64(directory.payload),signature:b64(directory.signature)});
  }));
  router.put('/directory',wrap(async(req,res)=>{
    noQuery(req);const body=publishDirectory.parse(req.body),payload=decodeNativeBase64(body.payload,undefined,65536),signature=decodeNativeBase64(body.signature,64);
    const current=await deps.db.nativeE2EEDirectory.findUnique({where:{userId:owner(req)},select:{payload:true,signature:true}});
    // Initial enrollment and exact no-op retries have no prior approved device.
    // Every mutation of an existing directory needs both root authority and an
    // active device, checked again inside the publication transaction.
    const identical=current&&Buffer.from(current.payload).equals(payload)&&Buffer.from(current.signature).equals(signature);
    const actor=current&&!identical?await authenticate(req,encodeCanonicalCBOR(new Map<number,CborValue>([[1,payload],[2,signature]]))):undefined;
    const result=await relay.publishDirectory(owner(req),payload,signature,actor);res.json({revision:result.revision,digest:b64(result.digest)});
  }));
  router.get('/directory/:userId/revisions/:revision/for/:messageId',wrap(async(req,res)=>{
    noQuery(req);const target=z.string().min(1).max(128).parse(req.params.userId);
    const revision=z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(z.number().int().max(2147483647)).parse(req.params.revision);
    const messageId=uuid.parse(req.params.messageId),actor=await authenticate(req,Buffer.alloc(0));
    const directory=await relay.deliveryDirectoryRevision(actor,target,revision,messageId);
    res.json({payload:b64(directory.payload),signature:b64(directory.signature)});
  }));
  router.get('/directory/:userId/initial',wrap(async(req,res)=>{
    noQuery(req);const target=z.string().min(1).max(128).parse(req.params.userId),actor=await authenticate(req,Buffer.alloc(0));
    const directory=await relay.directory(actor,target,true);res.json({payload:b64(directory.payload),signature:b64(directory.signature)});
  }));
  router.get('/directory/:userId',wrap(async(req,res)=>{
    noQuery(req);const target=z.string().min(1).max(128).parse(req.params.userId),actor=await authenticate(req,Buffer.alloc(0));
    const directory=await relay.directory(actor,target);res.json({payload:b64(directory.payload),signature:b64(directory.signature)});
  }));
  router.get('/prekeys',wrap(async(req,res)=>{
    noQuery(req);const actor=await authenticate(req,Buffer.alloc(0));res.json(await relay.prekeyInventory(actor));
  }));
  router.post('/prekeys',wrap(async(req,res)=>{
    noQuery(req);const body=publishPrekeys.parse(req.body);
    const bundles=body.bundles.map(b=>({...b,publicKey:decodeNativeBase64(b.publicKey,32),signature:decodeNativeBase64(b.signature,64),bindingSignature:decodeNativeBase64(b.bindingSignature,64)}));
    const actor=await authenticate(req,nativePrekeysRequestPayload(bundles));res.json(await relay.publishPrekeys(actor,bundles));
  }));
  router.post('/prekeys/retire',wrap(async(req,res)=>{
    noQuery(req);const body=z.object({version:z.literal(1),publicKeys:z.array(encoded).min(1).max(100)}).strict().parse(req.body);
    const keys=body.publicKeys.map(k=>decodeNativeBase64(k,32));
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,1],[2,keys]]));
    const actor=await authenticate(req,payload),result=await relay.retirePrekeys(actor,keys);
    res.json({version:result.version,retired:result.retired.map(b64)});
  }));
  router.post('/prekeys/claim',wrap(async(req,res)=>{
    noQuery(req);const body=claim.parse(req.body),payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,uuidBytes(body.conversationId)],[2,uuidBytes(body.recipientDeviceId)],[3,uuidBytes(body.messageId)]]));
    const actor=await authenticate(req,payload),result=await relay.claimPrekey(actor,body.conversationId,body.recipientDeviceId,body.messageId);
    res.json({id:result.id,deviceId:result.deviceId,publicKey:b64(result.publicKey),signature:b64(result.signature),bindingSignature:b64(result.bindingSignature),directoryRevision:result.directoryRevision,suite:result.suite,expiresAt:result.expiresAt.getTime()});
  }));
  router.get('/conversations/:id',wrap(async(req,res)=>{
    noQuery(req);const id=uuid.parse(req.params.id),actor=await authenticate(req,Buffer.alloc(0)),state=await relay.conversationState(actor,id);
    res.json({...state,directories:state.directories.map(d=>({...d,payload:b64(d.payload),signature:b64(d.signature)}))});
  }));
  router.post('/conversations/:id/require-encryption',wrap(async(req,res)=>{
    noQuery(req);const id=uuid.parse(req.params.id),body=requireEncryption.parse(req.body),own=decodeNativeBase64(body.ownDirectoryDigest,32),peer=decodeNativeBase64(body.peerDirectoryDigest,32);
    const fields=new Map<number,CborValue>([[1,own],[2,peer]]);if(body.retentionVersion)fields.set(3,body.retentionVersion);
    const actor=await authenticate(req,encodeCanonicalCBOR(fields));
    res.json(await relay.requireEncryption(actor,id,{own,peer,retentionVersion:body.retentionVersion}));
  }));
  router.post('/conversations/:id/retention',wrap(async(req,res)=>{
    noQuery(req);const id=uuid.parse(req.params.id);
    const body=z.object({version:z.number().int().min(1).max(2147483646),seconds:z.number().int().min(0).max(30*86400).nullable()}).strict().parse(req.body);
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,body.version],[2,body.seconds===null?[]:[body.seconds]]]));
    const actor=await authenticate(req,payload);res.json(await relay.updateRetention(actor,id,body));
  }));
  router.post('/directory-history/capabilities',wrap(async(req,res)=>{
    noQuery(req);z.object({version:z.literal(1)}).strict().parse(req.body);
    const actor=await authenticate(req,encodeCanonicalCBOR(new Map<number,CborValue>([[1,1]])));
    res.json(await relay.registerHistoryCapability(actor));
  }));
  router.post('/capabilities',wrap(async(req,res)=>{
    noQuery(req);const body=z.object({attachmentVersion:z.union([z.literal(1),z.literal(2)])}).strict().parse(req.body);
    const actor=await authenticate(req,encodeCanonicalCBOR(new Map<number,CborValue>([[1,body.attachmentVersion]])));
    res.json(await relay.registerAttachmentCapability(actor,body.attachmentVersion));
  }));
  // Admission precedes body allocation; retain the durable 64 MiB owner quota.
  const attachmentUploads=new Set<string>();
  router.post('/attachments-binary',(req,res,next)=>{
    const user=owner(req);if(attachmentUploads.has(user)){res.status(429).json({error:'native_attachment_upload_busy'});return;}
    attachmentUploads.add(user);const release=()=>attachmentUploads.delete(user);res.once('finish',release);res.once('close',release);next();
  },express.raw({type:'application/octet-stream',limit:NATIVE_ATTACHMENT_MAX_BYTES}),wrap(async(req,res)=>{
    noQuery(req);const value={id:uuid.parse(req.get('x-oneway-attachment-id')),conversationId:uuid.parse(req.get('x-oneway-conversation-id')),
      messageId:uuid.parse(req.get('x-oneway-message-id')),wireDigest:decodeNativeBase64(req.get('x-oneway-wire-digest')||'',32)};
    if(!Buffer.isBuffer(req.body)||req.body.length<29)throw new NativeRelayError(400,'invalid_native_attachment');
    const byteCount=req.body.length,payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,uuidBytes(value.id)],[2,uuidBytes(value.conversationId)],[3,uuidBytes(value.messageId)],[4,byteCount],[5,value.wireDigest]]));
    const actor=await authenticate(req,payload);res.json(await relay.uploadAttachment(actor,{...value,byteCount,ciphertext:req.body}));
  }));
  router.post('/attachments',wrap(async(req,res)=>{
    noQuery(req);const body=z.object({id:uuid,conversationId:uuid,messageId:uuid,byteCount:z.number().int().min(29).max(NATIVE_ATTACHMENT_MAX_BYTES),wireDigest:z.string().max(44),ciphertext:z.string().max(Math.ceil(NATIVE_ATTACHMENT_MAX_BYTES/3)*4)}).strict().parse(req.body);
    const digest=decodeNativeBase64(body.wireDigest,32),ciphertext=decodeNativeBase64(body.ciphertext,body.byteCount,NATIVE_ATTACHMENT_MAX_BYTES);
    const payload=encodeCanonicalCBOR(new Map<number,CborValue>([[1,uuidBytes(body.id)],[2,uuidBytes(body.conversationId)],[3,uuidBytes(body.messageId)],[4,body.byteCount],[5,digest]]));
    const actor=await authenticate(req,payload);res.json(await relay.uploadAttachment(actor,{...body,wireDigest:digest,ciphertext}));
  }));
  router.get('/attachments/:id',wrap(async(req,res)=>{
    noQuery(req);const id=uuid.parse(req.params.id),actor=await authenticate(req,Buffer.alloc(0)),value=await relay.attachment(actor,id);
    res.json({id:value.id,conversationId:value.conversationId,messageId:value.messageId,senderDeviceId:value.senderDeviceId,byteCount:value.byteCount,wireDigest:b64(value.wireDigest),ciphertext:b64(value.ciphertext)});
  }));
  router.post('/envelopes',wrap(async(req,res)=>{
    noQuery(req);const body=batch.parse(req.body),wires=body.envelopes.map(value=>decodeNativeBase64(value,undefined,128*1024));
    const actor=await authenticate(req,encodeCanonicalCBOR(wires)),result=await relay.enqueue(actor,wires);
    if(!result.retry&&deps.onQueued){
      const envelopes=wires.map(parseNativeEnvelope),first=envelopes[0];
      if([1,2,6].includes(first.contentType))for(const userId of new Set(envelopes.map(e=>e.recipientUserId)))if(userId!==actor.userId)
        void deps.onQueued({userId,conversationId:first.conversationId,messageId:first.messageId}).catch(()=>undefined);
    }
    res.status(result.retry?200:201).json(result);
  }));
  const mediaParams=z.object({purpose:z.enum(['call','chirp']),id:uuid});
  async function liveMedia(req:Request,actor:{userId:string}){
    const {purpose,id}=mediaParams.parse(req.params),session=await deps.mediaSession?.(purpose,id);
    if(!session||session.id!==id||session.purpose!==purpose||!session.participants.includes(actor.userId))throw new NativeRelayError(404,'native_media_session_not_found');
    return session;
  }
  router.post('/media/:purpose/:id/endpoint',wrap(async(req,res)=>{
    noQuery(req);z.object({version:z.literal(1)}).strict().parse(req.body);
    const actor=await authenticate(req,encodeCanonicalCBOR(new Map<number,CborValue>([[1,1]]))),session=await liveMedia(req,actor);
    const result=await relay.registerMediaEndpoint(actor,session);
    const fresh=await liveMedia(req,actor);
    if(!fresh.active||!fresh.accepted||fresh.roomName!==session.roomName||fresh.expiresAt!==session.expiresAt)throw new NativeRelayError(409,'native_media_session_changed');
    res.json(result);
  }));
  router.post('/media/:purpose/:id/envelopes',wrap(async(req,res)=>{
    noQuery(req);
    const body=z.object({context:z.string().max(22000),envelopes:z.array(z.string().max(180000)).min(1).max(1)}).strict().parse(req.body);
    const context=decodeNativeBase64(body.context,undefined,16384),wires=body.envelopes.map(w=>decodeNativeBase64(w,undefined,128*1024));
    const actor=await authenticate(req,encodeCanonicalCBOR(new Map<number,CborValue>([[1,context],[2,wires]]))),session=await liveMedia(req,actor);
    const result=await relay.enqueue(actor,wires,{session,context});
    const fresh=await liveMedia(req,actor);
    if(!fresh.active||!fresh.accepted||fresh.roomName!==session.roomName||fresh.expiresAt!==session.expiresAt)throw new NativeRelayError(409,'native_media_session_changed');
    res.status(result.retry?200:201).json(result);
  }));
  async function media(req:Request,res:express.Response,begin:boolean,rotate?:number){
    noQuery(req);const {purpose,id}=mediaParams.parse(req.params);
    const body=begin?z.object({attemptId:uuid}).strict().parse(req.body):undefined;
    const payload=body?encodeCanonicalCBOR(new Map<number,CborValue>([[1,uuidBytes(body.attemptId)]])):rotate?encodeCanonicalCBOR(new Map<number,CborValue>([[1,rotate]])):Buffer.alloc(0);
    const actor=await authenticate(req,payload),session=await deps.mediaSession?.(purpose,id);
    if(!session||session.id!==id||session.purpose!==purpose||!session.participants.includes(actor.userId))throw new NativeRelayError(404,'native_media_session_not_found');
    const state=await relay.mediaState(actor,session,body?.attemptId,rotate);
    const fresh=await deps.mediaSession?.(purpose,id);
    if(!fresh?.active||!fresh.accepted||fresh.roomName!==session.roomName||fresh.initiator!==session.initiator||
       [...fresh.participants].sort().join('|')!==[...session.participants].sort().join('|'))throw new NativeRelayError(409,'native_media_session_changed');
    res.json({...state,context:state.context?b64(state.context):null,directories:state.directories.map(d=>({...d,payload:b64(d.payload),signature:b64(d.signature)}))});
  }
  router.get('/media/:purpose/:id',wrap((req,res)=>media(req,res,false)));
  router.post('/media/:purpose/:id/epochs',wrap((req,res)=>media(req,res,true)));
  router.post('/media/:purpose/:id/rotate',wrap((req,res)=>{const body=z.object({generation:z.number().int().min(1).max(100)}).strict().parse(req.body);return media(req,res,false,body.generation);}));
  router.get('/envelopes',wrap(async(req,res)=>{
    noQuery(req);const actor=await authenticate(req,Buffer.alloc(0));res.json({envelopes:(await relay.pending(actor)).map(b64)});
  }));
  router.post('/inbox-page',wrap(async(req,res)=>{
    noQuery(req);const body=z.object({lane:z.enum(['text','media']),after:uuid.optional()}).strict().parse(req.body);
    const fields=new Map<number,CborValue>([[1,body.lane==='text'?1:2]]);if(body.after)fields.set(2,uuidBytes(body.after));
    const actor=await authenticate(req,encodeCanonicalCBOR(fields)),page=await relay.pendingPage(actor,body.lane,body.after);
    res.json({entries:page.entries.map(entry=>({...entry,wire:b64(entry.wire)})),next:page.next});
  }));
  router.post('/acknowledgements',wrap(async(req,res)=>{
    noQuery(req);const body=acknowledgements.parse(req.body),actor=await authenticate(req,encodeCanonicalCBOR(body.messageIds.map(uuidBytes)));
    res.json(await relay.acknowledge(actor,body.messageIds));
  }));
  return router;
}
