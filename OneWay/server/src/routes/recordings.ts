import express from "express";
import { z } from "zod";
import { randomUUID, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { EgressClient, EncodedFileOutput, S3Upload } from "livekit-server-sdk";
import { S3Client, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../lib/db";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";

const startSchema=z.object({callId:z.string().uuid()}).strict();
const consentSchema=z.object({callId:z.string().uuid(),allow:z.boolean()}).strict();
const stopSchema=z.object({egressId:z.string().min(1).max(200)}).strict();
type Provider={start(room:string,key:string):Promise<string>;stop(id:string):Promise<void>};
type Asset={stream:Readable;bytes?:number};
type Options={db?:PrismaClient;enabled?:boolean;privateStorageConfirmed?:boolean;provider?:()=>Provider|null;download?:(key:string)=>Promise<Asset>;now?:()=>number};
type Call={id:string;roomName:string;callerUserId:string;calleeUserId:string;networkType:string;status:string;startedAt:Date;endedAt:Date|null};
type Access={recordingId:string;callId:string;ownerId:string;scope:string;participants:string;objectKey:string};
class RecordingError extends Error{constructor(readonly status:number,readonly code:string){super(code)}}
const fail=(status:number,code:string):never=>{throw new RecordingError(status,code)};
const parties=(c:Call)=>[c.callerUserId,c.calleeUserId].sort();
const scope=(c:Call)=>createHash("sha256").update(JSON.stringify([c.id,c.roomName,parties(c),c.startedAt.toISOString()])).digest("hex");
function storage(){
 const accessKey=process.env.S3_ACCESS_KEY_ID??process.env.AWS_ACCESS_KEY_ID,secret=process.env.S3_SECRET_ACCESS_KEY??process.env.AWS_SECRET_ACCESS_KEY;
 const region=process.env.S3_REGION??process.env.AWS_REGION,bucket=process.env.S3_RECORDINGS_BUCKET;
 return accessKey&&secret&&region&&bucket?{accessKey,secret,region,bucket,endpoint:process.env.S3_ENDPOINT??"",forcePathStyle:process.env.S3_FORCE_PATH_STYLE==="true"}:null;
}
function defaultProvider():Provider|null{
 const c=storage(),host=process.env.LIVEKIT_HOST,key=process.env.LIVEKIT_API_KEY,secret=process.env.LIVEKIT_API_SECRET;
 if(!c||!host||!key||!secret)return null;
 const client=new EgressClient(host,key,secret);
 return{async start(room,objectKey){const output=new EncodedFileOutput({filepath:objectKey,output:{case:"s3",value:new S3Upload(c)}});
  return(await client.startRoomCompositeEgress(room,output)).egressId},async stop(id){await client.stopEgress(id)}};
}
async function defaultDownload(key:string):Promise<Asset>{
 const c=storage();if(!c)return fail(503,"private_storage_unavailable");
 const client=new S3Client({region:c.region,endpoint:c.endpoint||undefined,forcePathStyle:c.forcePathStyle,credentials:{accessKeyId:c.accessKey,secretAccessKey:c.secret}});
 const asset=await client.send(new GetObjectCommand({Bucket:c.bucket,Key:key}));
 if(!(asset.Body instanceof Readable))return fail(503,"recording_not_ready");
 return{stream:asset.Body,bytes:asset.ContentLength};
}
async function tables(db:PrismaClient){
 await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "CallRecordingConsentV1" ("callId" TEXT NOT NULL,"userId" TEXT NOT NULL,"scope" TEXT NOT NULL,"expiresAt" BIGINT NOT NULL,PRIMARY KEY("callId","userId"))');
 await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "CallRecordingAccessV1" ("recordingId" TEXT PRIMARY KEY,"callId" TEXT NOT NULL,"ownerId" TEXT NOT NULL,"scope" TEXT NOT NULL,"participants" TEXT NOT NULL,"objectKey" TEXT NOT NULL)');
}
/** This separately consented server-recording path never receives native media
 * keys. Execution and private-storage confirmation both default off. */
export function recordingsRouter(options:Options={}):express.Router{
 const router=express.Router(),db=options.db??prisma,now=options.now??Date.now;
 const enabled=()=>options.enabled??process.env.ONEWAY_RECORDINGS_ENABLED==="true";
 const privateStorage=()=>options.privateStorageConfirmed??process.env.ONEWAY_RECORDINGS_PRIVATE_STORAGE_CONFIRMED==="true";
 const provider=options.provider??defaultProvider,download=options.download??defaultDownload;
 let initialized:Promise<void>|undefined;
 const user=(req:express.Request)=>(req as AuthenticatedRequest).userId;
 const route=(work:(req:express.Request,res:express.Response)=>Promise<void>):express.RequestHandler=>(req,res,next)=>{void work(req,res).catch(next)};
 async function callFor(id:string,owner:string,active=false):Promise<Call>{
  const c=await db.callSession.findUnique({where:{id}});
  if(!c||!parties(c).includes(owner))return fail(404,"call_not_found");
  if(c.callerUserId===c.calleeUserId||await db.user.count({where:{id:{in:parties(c)},accountStatus:"active",loginDisabledAt:null,publicProfileHiddenAt:null}})!==2)return fail(409,"call_membership_unavailable");
  if(active&&(c.endedAt||c.status!=="connected"))return fail(409,"call_not_connected");return c;
 }
 async function unprotected(c:Call){
  if(c.roomName.startsWith("ow-call-")||c.roomName.startsWith("pstn-")||c.networkType.toLowerCase().includes("pstn"))return fail(409,"protected_or_external_recording_unavailable");
  if(await db.conversation.count({where:{nativeE2EERequired:true,participants:{some:{userId:c.callerUserId}},AND:[{participants:{some:{userId:c.calleeUserId}}}]}}))return fail(409,"protected_call_recording_unavailable");
 }
 async function consent(tx:Pick<PrismaClient,"$queryRawUnsafe">,c:Call){
  const rows=await tx.$queryRawUnsafe<{userId:string}[]>('SELECT "userId" FROM "CallRecordingConsentV1" WHERE "callId"=? AND "scope"=? AND "expiresAt">?',c.id,scope(c),now());
  return parties(c).every(id=>rows.some(r=>r.userId===id));
 }
 async function access(id:string,owner:string){
  const a=(await db.$queryRawUnsafe<Access[]>('SELECT * FROM "CallRecordingAccessV1" WHERE "recordingId"=?',id))[0];
  if(!a||!JSON.parse(a.participants).includes(owner))return fail(404,"recording_not_found");
  const c=await callFor(a.callId,owner);
  if(a.scope!==scope(c)||a.participants!==JSON.stringify(parties(c)))return fail(409,"recording_membership_changed");return a;
 }
 router.use(authMiddleware);
 router.use((_req,res,next)=>{res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});next()});
 router.use((req,_res,next)=>{void(async()=>{
  if((req as AuthenticatedRequest).authMode!=="jwt")return fail(401,"signed_session_required");
  const a=await db.user.findUnique({where:{id:user(req)},select:{accountStatus:true,loginDisabledAt:true,publicProfileHiddenAt:true}});
  if(!a||a.accountStatus!=="active"||a.loginDisabledAt||a.publicProfileHiddenAt)return fail(403,"account_not_active");
  initialized??=tables(db).catch(e=>{initialized=undefined;throw e});await initialized;
 })().then(()=>next(),next)});
 router.get("/status",route(async(_req,res)=>{res.json({enabled:enabled()&&privateStorage()&&provider()!==null,participantConsentRequired:true,protectedCallRecording:false,
  reason:!enabled()?"recording_execution_disabled":!privateStorage()?"private_storage_not_confirmed":!provider()?"recording_provider_not_configured":null})}));
 router.post("/consent",route(async(req,res)=>{
  const b=consentSchema.safeParse(req.body);if(!b.success)return fail(400,"invalid_body");
  const c=await callFor(b.data.callId,user(req),true);await unprotected(c);
  if(b.data.allow){
   if(!enabled()||!privateStorage()||!provider())return fail(503,"recording_not_ready");
   await db.$executeRawUnsafe('INSERT INTO "CallRecordingConsentV1" ("callId","userId","scope","expiresAt") VALUES (?,?,?,?) ON CONFLICT("callId","userId") DO UPDATE SET "scope"=excluded."scope","expiresAt"=excluded."expiresAt"',c.id,user(req),scope(c),now()+300000);
  }else{
   await db.$executeRawUnsafe('DELETE FROM "CallRecordingConsentV1" WHERE "callId"=? AND "userId"=?',c.id,user(req));
   const rows=await db.$queryRawUnsafe<{id:string;egressId:string|null}[]>('SELECT r."id",r."egressId" FROM "Recording" r JOIN "CallRecordingAccessV1" a ON a."recordingId"=r."id" WHERE a."callId"=? AND r."status" IN (\'recording\',\'reserved\',\'unconfirmed\')',c.id);
   for(const r of rows){if(r.egressId){const p=provider();if(!p)return fail(503,"recording_stop_unconfirmed");await p.stop(r.egressId)}
    await db.recording.update({where:{id:r.id},data:{status:r.egressId?"completed":"unconfirmed"}})}
  }
  res.json({callId:c.id,allowed:b.data.allow,allParticipantsConsented:await consent(db,c),required:2});
 }));
 router.post("/start",route(async(req,res)=>{
  const b=startSchema.safeParse(req.body);if(!b.success)return fail(400,"invalid_body");
  const c=await callFor(b.data.callId,user(req),true);await unprotected(c);
  if(!enabled()||!privateStorage())return fail(503,"recording_execution_disabled");
  const p=provider();if(!p)return fail(503,"recording_provider_not_configured");
  const id=randomUUID(),key="recordings/"+randomUUID()+".mp4",digest=scope(c);
  await db.$transaction(async tx=>{
   if(!await consent(tx,c))return fail(409,"all_participant_consent_required");
   const rows=await tx.$queryRawUnsafe<{id:string}[]>('SELECT r."id" FROM "Recording" r JOIN "CallRecordingAccessV1" a ON a."recordingId"=r."id" WHERE a."callId"=? AND r."status" IN (\'recording\',\'reserved\',\'unconfirmed\')',c.id);
   if(rows.length)return fail(409,"recording_attempt_already_exists");
   await tx.recording.create({data:{id,roomName:c.roomName,fileUrl:"private-recording:"+key,status:"reserved"}});
   await tx.$executeRawUnsafe('INSERT INTO "CallRecordingAccessV1" ("recordingId","callId","ownerId","scope","participants","objectKey") VALUES (?,?,?,?,?,?)',id,c.id,user(req),digest,JSON.stringify(parties(c)),key);
  });
  let egressId:string|undefined;
  try{
   const latest=await callFor(c.id,user(req),true);if(scope(latest)!==digest||!await consent(db,latest))return fail(409,"call_or_consent_changed");
   egressId=await p.start(c.roomName,key);if(!egressId||!await consent(db,await callFor(c.id,user(req),true)))return fail(409,"call_or_consent_changed");
   await db.recording.update({where:{id},data:{egressId,status:"recording"}});res.json({ok:true,id,egressId});
  }catch{
   if(egressId)try{await p.stop(egressId)}catch{/* preserve uncertainty; never retry the start */}
   await db.recording.update({where:{id},data:{status:"unconfirmed",...(egressId?{egressId}:{})}});return fail(503,"recording_start_unconfirmed");
  }
 }));
 router.post("/stop",route(async(req,res)=>{
  const b=stopSchema.safeParse(req.body);if(!b.success)return fail(400,"invalid_body");
  const r=await db.recording.findUnique({where:{egressId:b.data.egressId}});if(!r)return fail(404,"recording_not_found");await access(r.id,user(req));
  if(r.status!=="completed"){const p=provider();if(!p)return fail(503,"recording_stop_unconfirmed");await p.stop(b.data.egressId);await db.recording.update({where:{id:r.id},data:{status:"completed"}})}res.json({ok:true});
 }));
 router.get("/",route(async(req,res)=>{
  const rows=await db.$queryRawUnsafe<(Access&{createdAt:number|string;status:string;roomName:string})[]>('SELECT a.*,r."createdAt",r."status",r."roomName" FROM "CallRecordingAccessV1" a JOIN "Recording" r ON r."id"=a."recordingId" WHERE a."ownerId"=? OR a."participants" LIKE ? ORDER BY r."createdAt" DESC LIMIT 200',user(req),'%\"'+user(req)+'\"%');
  const visible=[];
  for(const r of rows){try{await access(r.recordingId,user(req));visible.push({id:r.recordingId,callId:r.callId,roomName:r.roomName,status:r.status,createdAt:new Date(r.createdAt).toISOString(),fileUrl:"/api/recordings/"+r.recordingId+"/audio"})}catch(e){if(!(e instanceof RecordingError))throw e}}
  res.json(visible);
 }));
 router.get("/:id/audio",route(async(req,res)=>{
  if(!z.string().uuid().safeParse(req.params.id).success)return fail(404,"recording_not_found");
  const a=await access(req.params.id as string,user(req)),r=await db.recording.findUnique({where:{id:a.recordingId}});
  if(!r||r.status!=="completed"||!privateStorage())return fail(409,"recording_not_ready");
  const file=await download(a.objectKey);
  try { await access(a.recordingId,user(req)); } catch(error) { file.stream.destroy(); throw error; }
  res.set({"Content-Type":"video/mp4","Content-Disposition":'inline; filename="OneWay-recording.mp4"',"Content-Security-Policy":"default-src 'none'; sandbox"});
  if(file.bytes!==undefined)res.set("Content-Length",String(file.bytes));res.on("close",()=>file.stream.destroy());file.stream.on("error",()=>res.destroy());file.stream.pipe(res);
 }));
 router.use((error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
  if(res.headersSent){res.destroy();return}res.status(error instanceof RecordingError?error.status:503).json({error:error instanceof RecordingError?error.code:"recording_temporarily_unavailable"});
 });return router;
}


/** Called only by the deletion orchestrator after its due/legal-hold claim.
 * Exact private object bindings survive provider/storage failures for retry. */
export async function purgePrivateRecordingsOwner(db: PrismaClient, owner: string, options: {
 provider?: () => Provider | null; deleteObject?: (key: string) => Promise<void>
} = {}): Promise<void> {
 const exists=await db.$queryRawUnsafe<{name:string}[]>(`SELECT name FROM sqlite_master WHERE type='table' AND name='CallRecordingAccessV1'`);
 if(!exists.length)return;
 const rows=await db.$queryRawUnsafe<(Access&{status:string;egressId:string|null})[]>(`SELECT a.*,r."status",r."egressId" FROM "CallRecordingAccessV1" a LEFT JOIN "Recording" r ON r."id"=a."recordingId" WHERE a."ownerId"=? OR a."participants" LIKE ?`,owner,'%"'+owner+'"%');
 const remove=options.deleteObject??(async(key:string)=>{
  const c=storage();if(!c)throw Error("recording_storage_cleanup_pending");
  const client=new S3Client({region:c.region,endpoint:c.endpoint||undefined,forcePathStyle:c.forcePathStyle,credentials:{accessKeyId:c.accessKey,secretAccessKey:c.secret}});
  await client.send(new DeleteObjectCommand({Bucket:c.bucket,Key:key}));
 });
 for(const row of rows){
  let participants:unknown;try{participants=JSON.parse(row.participants)}catch{throw Error("recording_owner_cleanup_unverified")}
  if(!Array.isArray(participants)||!participants.includes(owner)||!/^recordings\/[0-9a-f-]{36}\.mp4$/.test(row.objectKey))throw Error("recording_owner_cleanup_unverified");
  // Once stopping is confirmed, remember it before deleting the object. A
  // storage retry must not start another capture or require another stop.
  if(!["completed","deletion_ready"].includes(row.status)){
   if(!row.egressId)throw Error("recording_execution_cleanup_pending");
   const p=(options.provider??defaultProvider)();if(!p)throw Error("recording_execution_cleanup_pending");
   await db.recording.update({where:{id:row.recordingId},data:{status:"deletion_pending"}});
   await p.stop(row.egressId);
  }
  await db.recording.update({where:{id:row.recordingId},data:{status:"deletion_ready"}});
  await remove(row.objectKey);
  await db.$transaction(async tx=>{
   await tx.$executeRawUnsafe(`DELETE FROM "CallRecordingAccessV1" WHERE "recordingId"=? AND "objectKey"=?`,row.recordingId,row.objectKey);
   await tx.recording.deleteMany({where:{id:row.recordingId,status:"deletion_ready"}});
   await tx.$executeRawUnsafe(`DELETE FROM "CallRecordingConsentV1" WHERE "callId"=?`,row.callId);
  });
 }
 await db.$executeRawUnsafe(`DELETE FROM "CallRecordingConsentV1" WHERE "userId"=? OR "callId" IN (SELECT "id" FROM "CallSession" WHERE "callerUserId"=? OR "calleeUserId"=?)`,owner,owner,owner);
}

export async function exportPrivateRecordingsOwner(db: PrismaClient, owner: string) {
 const exists=await db.$queryRawUnsafe<{name:string}[]>(`SELECT name FROM sqlite_master WHERE type='table' AND name='CallRecordingAccessV1'`);
 if(!exists.length)return [];
 const rows=await db.$queryRawUnsafe<(Access&{createdAt:Date|string;status:string})[]>(`SELECT a.*,r."status",r."createdAt" FROM "CallRecordingAccessV1" a JOIN "Recording" r ON r."id"=a."recordingId" WHERE a."ownerId"=? OR a."participants" LIKE ? ORDER BY r."createdAt"`,owner,'%"'+owner+'"%');
 return rows.filter(row=>{try{const p=JSON.parse(row.participants);return Array.isArray(p)&&p.includes(owner)}catch{return false}})
  .map(row=>({id:row.recordingId,callId:row.callId,status:row.status,createdAt:new Date(row.createdAt).toISOString()}));
}
