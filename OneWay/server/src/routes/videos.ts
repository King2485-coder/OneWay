import type { StandardMutationBridge } from "../services/standard181/policy/mutation-contract";
// Awaited original handlers only; no business/crypto rule is replaced.
const { installStandardMutationRouteGuards } = require("../services/standard181/policy/oneway-mutation-bridge.mjs");
// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import express,{RequestHandler} from 'express';
import type {PrismaClient} from '@prisma/client';
import {createHash,randomUUID} from 'node:crypto';
import {statfs} from 'node:fs/promises';
import {z} from 'zod';
import rateLimit from 'express-rate-limit';
import {recordAuditEvent} from '../services/audit/AuditEventService';
import type {ObjectStorage} from '../lib/storage/ObjectStorage';
import {LocalObjectStorage} from '../lib/storage/LocalObjectStorage';
import {encryptString,decryptString,isFieldEncryptionEnabled} from '../services/privacy/EncryptionService';
import {approvedContacts,ghostMode,mayCommunicate,communicationBlocked} from '../services/AccountVisibility';
import {VIDEO_MAX_BYTES,VIDEO_MAX_SECONDS,VIDEO_CHUNK_BYTES,VideoError,inspectVideo} from '../services/VideoPolicy';

const uuid=z.string().uuid().transform(x=>x.toLowerCase()),day=86400000;
type Upload={id:string;ownerId:string;byteCount:number;receivedBytes:number;state:string;metadata:string;duration:number|null;visibility:string;kind:string;createdAtMs:bigint;expiresAtMs:bigint|null};
type Chunk={uploadId:string;part:number;storageKey:string;digest:string;byteCount:number};
const input=z.object({id:uuid,byteCount:z.number().int().min(32).max(VIDEO_MAX_BYTES)}).strict();
const publication=z.object({caption:z.string().trim().max(2000),visibility:z.enum(['onlyMe','friends','everyone']),kind:z.enum(['video','story'])}).strict();

/** Long-form public/audience video is separate from direct E2EE attachments.
 * Upload is private until an explicit publish. Storage is encrypted at rest;
 * every playback range rechecks the current account, blocks and audience. */
export function videosRouter(deps:{db:PrismaClient;authenticate:RequestHandler;storage?:ObjectStorage|null;clock?:()=>number;space?:(bytes:number)=>Promise<void>;standardMutations?:StandardMutationBridge}){
  const {db}=deps,now=deps.clock??Date.now,router=express.Router();
  const root=process.env.ONEWAY_PRIVATE_CLOUD_DIR;
  const storage=deps.storage===undefined?(root?new LocalObjectStorage({root}):null):deps.storage;
  const uid=(req:express.Request)=>(req as express.Request&{userId:string}).userId;
  const busy=new Set<string>(),uploadingOwners=new Set<string>();
  const space=deps.space??(async(bytes:number)=>{if(root){const disk=await statfs(root);if(disk.bavail*disk.bsize<512*1024*1024+bytes*1.5)throw new VideoError(503,'video_storage_busy');}});
  async function initialize(){
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "LongVideoUpload" ("id" TEXT PRIMARY KEY,"ownerId" TEXT NOT NULL REFERENCES "User"("id"),"byteCount" INTEGER NOT NULL,"receivedBytes" INTEGER NOT NULL DEFAULT 0,"state" TEXT NOT NULL,"metadata" TEXT NOT NULL,"duration" REAL,"visibility" TEXT NOT NULL DEFAULT 'onlyMe',"kind" TEXT NOT NULL DEFAULT 'video',"createdAtMs" BIGINT NOT NULL,"expiresAtMs" BIGINT)`);
    await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "LongVideoOwner" ON "LongVideoUpload"("ownerId","state")`);
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "LongVideoChunk" ("uploadId" TEXT NOT NULL REFERENCES "LongVideoUpload"("id"),"part" INTEGER NOT NULL,"storageKey" TEXT NOT NULL UNIQUE,"digest" TEXT NOT NULL,"byteCount" INTEGER NOT NULL,PRIMARY KEY("uploadId","part"))`);
  }
  const ready=initialize();void ready.catch(()=>undefined);
  const wrap=(fn:(req:express.Request,res:express.Response)=>Promise<unknown>):RequestHandler=>(req,res)=>{return fn(req,res).catch(e=>{
    if(res.headersSent){res.destroy();return;}
    res.status(e instanceof VideoError?e.status:e instanceof z.ZodError?400:503).json({error:e instanceof VideoError?e.code:e instanceof z.ZodError?'invalid_video_request':'video_unavailable'});
  });};
  const row=async(id:string)=>(await db.$queryRawUnsafe<Upload[]>('SELECT * FROM "LongVideoUpload" WHERE "id"=?',id))[0];
  const parts=(id:string)=>db.$queryRawUnsafe<Chunk[]>('SELECT * FROM "LongVideoChunk" WHERE "uploadId"=? ORDER BY "part"',id);
  async function own(req:express.Request){const r=await row(uuid.parse(req.params.id));if(!r||r.ownerId!==uid(req)||['deleting','deleted'].includes(r.state)||(r.expiresAtMs!==null&&Number(r.expiresAtMs)<=now()))throw new VideoError(404,'video_not_found');return r;}
  async function publicAllowed(owner:string){return !await ghostMode(db,owner)&&Boolean(await db.socialProfile.findFirst({where:{userId:owner,discoverable:true}}));}
  async function visible(r:Upload,viewer:string){
    if(!await db.user.findFirst({where:{id:viewer,accountStatus:'active',publicProfileHiddenAt:null},select:{id:true}})||(await row(r.id))?.state!=='published'||r.state!=='published'||(r.expiresAtMs!==null&&Number(r.expiresAtMs)<=now())||!await db.user.findFirst({where:{id:r.ownerId,accountStatus:'active',publicProfileHiddenAt:null},select:{id:true}}))return false;
    if(r.ownerId===viewer)return true;
    if(await communicationBlocked(db,r.ownerId,viewer))return false;
    return r.visibility==='everyone'?publicAllowed(r.ownerId):r.visibility==='friends'&&(await approvedContacts(db,r.ownerId)).includes(viewer)&&await mayCommunicate(db,r.ownerId,viewer);
  }
  function meta(r:Upload){return JSON.parse(decryptString(r.metadata,{purpose:'long-video-metadata',id:r.id,owner:r.ownerId})) as {caption:string};}
  async function dto(r:Upload,viewer:string){return{id:r.id,authorId:r.ownerId,authorDisplayName:(await db.user.findUnique({where:{id:r.ownerId},select:{displayName:true}}))?.displayName??'OneWay member',caption:meta(r).caption,byteCount:r.byteCount,duration:r.duration,kind:r.kind,visibility:r.visibility,isMine:r.ownerId===viewer,createdAt:new Date(Number(r.createdAtMs)).toISOString()};}
  async function clear(r:Upload){
    await db.$executeRawUnsafe('UPDATE "LongVideoUpload" SET "state"=\'deleting\' WHERE "id"=?',r.id);
    for(const p of await parts(r.id))await storage!.delete(p.storageKey);
    await db.$transaction([db.$executeRawUnsafe('DELETE FROM "LongVideoChunk" WHERE "uploadId"=?',r.id),db.$executeRawUnsafe('UPDATE "LongVideoUpload" SET "state"=\'deleted\',"byteCount"=0,"receivedBytes"=0,"expiresAtMs"=NULL,"metadata"=? WHERE "id"=? AND "state"=\'deleting\'',encryptString(JSON.stringify({caption:''}),{purpose:'long-video-metadata',id:r.id,owner:r.ownerId}),r.id)]);
  }
  async function cleanup(){if(!storage)return;for(const r of await db.$queryRawUnsafe<Upload[]>('SELECT * FROM "LongVideoUpload" WHERE "state"=\'deleting\' OR "expiresAtMs"<=? LIMIT 10',now()))if(!busy.has(r.id))await clear(r);}
  const cleanupTimer=setInterval(()=>{void ready.then(cleanup).catch(()=>undefined);},60000);cleanupTimer.unref();
  async function chunk(r:Upload,p:Chunk){
    const object=await storage!.read(p.storageKey);if(!object)throw new VideoError(503,'video_unavailable');
    const buffers:Buffer[]=[];let length=0;for await(const b of object.stream){length+=b.length;if(length>2*VIDEO_CHUNK_BYTES+8192){object.stream.destroy();throw new VideoError(503,'video_unavailable');}buffers.push(Buffer.from(b));}
    const data=Buffer.from(decryptString(Buffer.concat(buffers).toString(),{purpose:'long-video-chunk',id:r.id+':'+p.part,owner:r.ownerId}),'base64');
    if(data.length!==p.byteCount||createHash('sha256').update(data).digest('hex')!==p.digest)throw new VideoError(503,'video_unavailable');return data;
  }
  function reader(r:Upload,ps:Chunk[]){let cached=-1,data=Buffer.alloc(0);return async(offset:number,length:number)=>{
    if(offset<0||length<0||length>4*1024*1024||offset+length>r.byteCount)throw new VideoError(400,'invalid_video');
    const out:Buffer[]=[];while(length){const index=Math.floor(offset/VIDEO_CHUNK_BYTES),p=ps[index];if(!p||p.part!==index)throw new VideoError(503,'video_unavailable');
      if(cached!==index){data=await chunk(r,p);cached=index;}
      const start=offset%VIDEO_CHUNK_BYTES,take=Math.min(length,data.length-start);if(take<=0)throw new VideoError(503,'video_unavailable');out.push(data.subarray(start,start+take));offset+=take;length-=take;}
    return Buffer.concat(out);
  };}
  router.get('/status',wrap(async(_req,res)=>{await ready;res.json({enabled:Boolean(storage)&&isFieldEncryptionEnabled(),maxDurationSeconds:VIDEO_MAX_SECONDS,maxBytes:VIDEO_MAX_BYTES,chunkBytes:VIDEO_CHUNK_BYTES,version:1});}));
  router.use(deps.authenticate);
  if(deps.standardMutations)installStandardMutationRouteGuards(router,deps.standardMutations);
  router.use((_req,res,next)=>{res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});next();});
  router.use((req,res,next)=>{void (async()=>{await ready;if(!storage||!isFieldEncryptionEnabled())throw new VideoError(503,'video_unavailable');if(!await db.user.findFirst({where:{id:uid(req),accountStatus:'active',publicProfileHiddenAt:null},select:{id:true}}))throw new VideoError(401,'account_not_active');next();})().catch(e=>res.status(e instanceof VideoError?e.status:503).json({error:e instanceof VideoError?e.code:'video_unavailable'}));});
  const writes=rateLimit({windowMs:60000,limit:1200,standardHeaders:true,legacyHeaders:false,keyGenerator:req=>uid(req)});
  const controls=rateLimit({windowMs:60000,limit:60,standardHeaders:true,legacyHeaders:false,keyGenerator:req=>uid(req)});
  router.use((req,res,next)=>{if(req.method==='PUT')writes(req,res,next);else if(['POST','DELETE'].includes(req.method))controls(req,res,next);else next();});
  router.get('/',wrap(async(req,res)=>{const out=[];for(const r of await db.$queryRawUnsafe<Upload[]>('SELECT * FROM "LongVideoUpload" WHERE "state"=\'published\' ORDER BY "createdAtMs" DESC LIMIT 100'))if(await visible(r,uid(req)))out.push(await dto(r,uid(req)));res.json({videos:out});}));
  router.post('/uploads',wrap(async(req,res)=>{
    const value=input.parse(req.body),owner=uid(req);await cleanup();const old=await row(value.id);
    if(old){if(old.ownerId!==owner||old.byteCount!==value.byteCount||['deleting','deleted'].includes(old.state))throw new VideoError(409,'video_upload_conflict');return res.json({id:old.id,receivedBytes:old.receivedBytes,state:old.state,chunkBytes:VIDEO_CHUNK_BYTES});}
    await space(value.byteCount);
    await db.$transaction(async tx=>{
      const usage=await tx.$queryRawUnsafe<{n:bigint;bytes:bigint;pending:bigint}[]>('SELECT COUNT(*) AS n,COALESCE(SUM("byteCount"),0) AS bytes,COALESCE(SUM(CASE WHEN "state" IN (\'uploading\',\'ready\') THEN 1 ELSE 0 END),0) AS pending FROM "LongVideoUpload" WHERE "ownerId"=? AND "state"!=\'deleted\'',owner);
      if(Number(usage[0].n)>=25||Number(usage[0].bytes)+value.byteCount>2*1024*1024*1024||Number(usage[0].pending)>0)throw new VideoError(429,'video_storage_limit');
      await tx.$executeRawUnsafe('INSERT INTO "LongVideoUpload" ("id","ownerId","byteCount","state","metadata","createdAtMs","expiresAtMs") VALUES (?,?,?,\'uploading\',?,?,?)',value.id,owner,value.byteCount,encryptString(JSON.stringify({caption:''}),{purpose:'long-video-metadata',id:value.id,owner}),now(),now()+day);
    });res.status(201).json({id:value.id,receivedBytes:0,state:'uploading',chunkBytes:VIDEO_CHUNK_BYTES});
  }));
  router.get('/uploads/:id',wrap(async(req,res)=>{const r=await own(req);res.json({id:r.id,receivedBytes:r.receivedBytes,state:r.state,chunkBytes:VIDEO_CHUNK_BYTES});}));
  router.put('/uploads/:id/chunk',(req,res,next)=>{
    void (async()=>{
      const r=await own(req),owner=uid(req);
      if(r.state!=='uploading')throw new VideoError(409,'video_upload_conflict');
      if(busy.has(r.id)||uploadingOwners.has(owner)||busy.size>=8)throw new VideoError(429,'video_upload_busy');
      busy.add(r.id);uploadingOwners.add(owner);const release=()=>{busy.delete(r.id);uploadingOwners.delete(owner);};res.once('finish',release);res.once('close',release);next();
    })().catch(e=>res.status(e instanceof VideoError?e.status:400).json({error:e instanceof VideoError?e.code:'invalid_video_request'}));
  },express.raw({type:'application/octet-stream',limit:VIDEO_CHUNK_BYTES}),wrap(async(req,res)=>{
    const r=await own(req),offset=Number(req.get('x-oneway-upload-offset')),body=req.body;
    if(r.state!=='uploading'||!Buffer.isBuffer(body)||!Number.isSafeInteger(offset)||offset<0||offset%VIDEO_CHUNK_BYTES||!body.length||body.length!==Math.min(VIDEO_CHUNK_BYTES,r.byteCount-offset))throw new VideoError(400,'invalid_video_chunk');
    const digest=createHash('sha256').update(body).digest('hex'),part=offset/VIDEO_CHUNK_BYTES;
    if(offset<r.receivedBytes){const old=(await parts(r.id)).find(p=>p.part===part);if(!old||old.digest!==digest||old.byteCount!==body.length)throw new VideoError(409,'video_chunk_conflict');return res.json({receivedBytes:r.receivedBytes});}
    if(offset!==r.receivedBytes)throw new VideoError(409,'video_offset_mismatch');await space(body.length);
    const key='long-videos/'+createHash('sha256').update(r.ownerId).digest('hex')+'/'+randomUUID();
    const encrypted=encryptString(body.toString('base64'),{purpose:'long-video-chunk',id:r.id+':'+part,owner:r.ownerId});await storage!.put(key,Buffer.from(encrypted),'application/octet-stream');
    try{await db.$transaction(async tx=>{const changed=await tx.$executeRawUnsafe('UPDATE "LongVideoUpload" SET "receivedBytes"=? WHERE "id"=? AND "receivedBytes"=? AND "state"=\'uploading\'',offset+body.length,r.id,offset);if(changed!==1)throw new VideoError(409,'video_offset_mismatch');await tx.$executeRawUnsafe('INSERT INTO "LongVideoChunk" ("uploadId","part","storageKey","digest","byteCount") VALUES (?,?,?,?,?)',r.id,part,key,digest,body.length);});}catch(e){await storage!.delete(key);throw e;}
    res.json({receivedBytes:offset+body.length});
  }));
  router.post('/uploads/:id/complete',wrap(async(req,res)=>{
    const r=await own(req);if(r.state==='ready'||r.state==='published')return res.json({state:r.state,duration:r.duration});
    if(r.state!=='uploading'||r.receivedBytes!==r.byteCount)throw new VideoError(409,'video_upload_incomplete');
    const ps=await parts(r.id);if(ps.length!==Math.ceil(r.byteCount/VIDEO_CHUNK_BYTES)||ps.some((p,i)=>p.part!==i))throw new VideoError(409,'video_upload_incomplete');
    const inspected=await inspectVideo(r.byteCount,reader(r,ps));
    await db.$executeRawUnsafe('UPDATE "LongVideoUpload" SET "state"=\'ready\',"duration"=? WHERE "id"=? AND "state"=\'uploading\'',inspected.duration,r.id);res.json({state:'ready',duration:inspected.duration});
  }));
  router.post('/uploads/:id/publish',wrap(async(req,res)=>{
    const r=await own(req),value=publication.parse(req.body);
    if(r.state==='published'){if(r.visibility!==value.visibility||r.kind!==value.kind||meta(r).caption!==value.caption)throw new VideoError(409,'video_publication_conflict');return res.json(await dto(r,uid(req)));}
    if(r.state!=='ready')throw new VideoError(409,'video_upload_incomplete');if(value.visibility==='everyone'&&!await publicAllowed(r.ownerId))throw new VideoError(403,'public_profile_required');
    await db.$executeRawUnsafe('UPDATE "LongVideoUpload" SET "state"=\'published\',"metadata"=?,"visibility"=?,"kind"=?,"createdAtMs"=?,"expiresAtMs"=? WHERE "id"=? AND "state"=\'ready\'',encryptString(JSON.stringify({caption:value.caption}),{purpose:'long-video-metadata',id:r.id,owner:r.ownerId}),value.visibility,value.kind,now(),value.kind==='story'?now()+day:null,r.id);
    res.status(201).json(await dto((await row(r.id))!,uid(req)));
  }));
  router.get('/:id/media',wrap(async(req,res)=>{
    const r=await row(uuid.parse(req.params.id));if(!r||!await visible(r,uid(req)))throw new VideoError(404,'video_not_found');
    let start=0,end=r.byteCount-1;const range=req.get('Range');if(range){const m=/^bytes=(\d+)-(\d*)$/.exec(range);if(!m)throw new VideoError(416,'invalid_video_range');start=Number(m[1]);end=m[2]?Number(m[2]):end;if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||end>=r.byteCount)throw new VideoError(416,'invalid_video_range');}
    const read=reader(r,await parts(r.id));res.status(range?206:200).set({'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':String(end-start+1)});if(range)res.set('Content-Range',`bytes ${start}-${end}/${r.byteCount}`);
    while(start<=end&&!res.destroyed){if(!await visible(r,uid(req)))throw new VideoError(404,'video_not_found');const data=await read(start,Math.min(VIDEO_CHUNK_BYTES,end-start+1));if(!res.write(data))await new Promise<void>(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve();};res.once('drain',done);res.once('close',done);});start+=data.length;}res.end();
  }));
  router.delete('/:id',wrap(async(req,res)=>{const r=await row(uuid.parse(req.params.id));if(!r||r.ownerId!==uid(req))throw new VideoError(404,'video_not_found');if(busy.has(r.id))throw new VideoError(409,'video_upload_busy');await clear(r);res.status(204).end();}));
  router.post('/:id/report',wrap(async(req,res)=>{
    const r=await row(uuid.parse(req.params.id)),reason=z.enum(['spam','harassment','harmful_content','other']).parse(req.body?.reason);
    if(!r||!await visible(r,uid(req)))throw new VideoError(404,'video_not_found');
    const event=await recordAuditEvent(db,{actorId:uid(req),actorType:'user',action:'safety.report.created',resourceType:'long_video',resourceId:r.id,metadata:{reason,ownerId:r.ownerId,reviewStatus:'pending'}});
    res.status(201).json({ok:true,reportId:event.id});
  }));
  router.post('/:id/block',wrap(async(req,res)=>{
    const r=await row(uuid.parse(req.params.id)),viewer=uid(req);if(!r||r.ownerId===viewer||!await visible(r,viewer))throw new VideoError(404,'video_not_found');
    await db.oneWayContact.upsert({where:{userId_contactUserId:{userId:viewer,contactUserId:r.ownerId}},create:{userId:viewer,contactUserId:r.ownerId,status:'blocked',direction:'blocked',blockedAt:new Date()},update:{status:'blocked',direction:'blocked',blockedAt:new Date()}});res.json({ok:true});
  }));
  router.use((error:unknown,_req:express.Request,res:express.Response,next:express.NextFunction)=>{if((error as {type?:string})?.type==='entity.too.large')res.status(413).json({error:'video_chunk_size_limit'});else next(error);});
  return router;
}
