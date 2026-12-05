// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import express from 'express';

const directory=mkdtempSync(join(tmpdir(),'oneway-direct-attachments-'));
process.env.DATABASE_URL='file:'+join(directory,'test.db');
process.env.NODE_ENV='test';process.env.JWT_AUTH_REQUIRED='false';
// Exercise the existing server-at-rest codec, not a claim of end-to-end encryption.
process.env.FIELD_ENCRYPTION_ENABLED='true';
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
process.env.FIELD_HASH_KEY_BASE64=randomBytes(32).toString('base64');
const [alice,bob,outsider]=[randomUUID(),randomUUID(),randomUUID()];
let db:any,server:ReturnType<express.Express['listen']>,base:string,conversation:string,unapprovedConversation:string;
const endpoint=()=>'/conversations/'+conversation+'/messages';
const packet=(mediaType:'file'|'audio',fileName:string,mimeType:string,payload:Buffer)=>({mediaType,fileName,mimeType,byteCount:payload.length,payloadBase64:payload.toString('base64')});
async function request(user:string|undefined,path:string,method='GET',body?:unknown){
 const response=await fetch(base+path,{method,headers:{...(user?{'X-Dev-User-Id':user}:{}),'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 return{status:response.status,data:await response.json()};
}
before(async()=>{
 writeFileSync(join(directory,'test.db'),'');
 const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});
 assert.equal(setup.status,0,setup.stderr);
 db=(await import('../src/lib/db')).prisma;
 for(const id of [alice,bob,outsider])await db.user.create({data:{id,displayName:'Synthetic attachment account'}});
 for(const [userId,contactUserId]of [[alice,bob],[bob,alice]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 conversation=(await db.conversation.create({data:{type:'direct',expirationMode:'off',participants:{create:[{userId:alice},{userId:bob}]}}})).id;
 unapprovedConversation=(await db.conversation.create({data:{type:'direct',expirationMode:'off',participants:{create:[{userId:alice},{userId:outsider}]}}})).id;
 const app=express();app.use(express.json({limit:'10mb'}));app.use((await import('../src/routes/messages')).messagesRouter());
 app.use((error:any,_req:any,res:any,_next:any)=>res.status(500).json({error:error.message}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(done=>server.once('listening',done));
 base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}await db?.$disconnect();rmSync(directory,{recursive:true,force:true});});

test('approved direct messages preserve document, contact, calendar and voice attachment bytes and metadata',async()=>{
 // The relay treats these fixtures as opaque bytes, not validated media codecs.
 const samples=[
  packet('file','notes-✓.txt','text/plain',Buffer.from('Synthetic document <&> ✓\nSecond line.')),
  packet('file','contact.vcf','text/vcard',Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Synthetic Contact\r\nEND:VCARD\r\n')),
  packet('file','event.ics','text/calendar',Buffer.from('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:synthetic\r\nSUMMARY:Test event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')),
  packet('audio','voice-message.m4a','audio/mp4',Buffer.from('Synthetic opaque voice payload '+randomUUID()))
 ];
 for(const [index,attachment]of samples.entries()){
  const sender=index%2?bob:alice,recipient=index%2?alice:bob;
  const sent=await request(sender,endpoint(),'POST',{body:'',attachment,clientMessageId:randomUUID(),disappearing:'keep'});
  assert.equal(sent.status,201,JSON.stringify(sent.data));assert.deepEqual(sent.data.message.attachment,attachment);
  const received=await request(recipient,endpoint());assert.equal(received.status,200);
  const message=received.data.messages.find((m:any)=>m.id===sent.data.message.id);assert.ok(message);
  assert.equal(message.senderId,sender);assert.deepEqual(message.attachment,attachment);
  const stored=await db.message.findUniqueOrThrow({where:{id:sent.data.message.id}});
  assert.equal(stored.ciphertext.includes(attachment.payloadBase64),false);assert.equal(stored.ciphertext.includes(attachment.fileName),false);
  assert.deepEqual(Buffer.from(message.attachment.payloadBase64,'base64'),Buffer.from(attachment.payloadBase64,'base64'));
 }
});

test('voice and files remain authenticated, participant-scoped and subject to current reciprocal contact consent',async()=>{
 const attachment=packet('audio','voice.m4a','audio/mp4',Buffer.from('Synthetic guarded audio'));
 const count=await db.message.count();
 assert.equal((await request(undefined,endpoint(),'POST',{attachment})).status,401);
 assert.equal((await request(outsider,endpoint())).status,404);
 assert.equal((await request(outsider,endpoint(),'POST',{attachment})).status,404);
 const unapproved=await request(alice,'/conversations/'+unapprovedConversation+'/messages','POST',{attachment});
 assert.equal(unapproved.status,403);assert.equal(unapproved.data.error,'contact_approval_required');
 await db.oneWayContact.update({where:{userId_contactUserId:{userId:bob,contactUserId:alice}},data:{status:'pending'}});
 try{assert.equal((await request(alice,endpoint(),'POST',{attachment})).status,403);}
 finally{await db.oneWayContact.update({where:{userId_contactUserId:{userId:bob,contactUserId:alice}},data:{status:'connected'}});}
 assert.equal(await db.message.count(),count);
});

test('after-read voice attachment expires to a content-free tombstone only after visible read',async()=>{
 const attachment=packet('audio','private-voice.m4a','audio/mp4',Buffer.from('Synthetic expiring audio '+randomUUID()));
 const sent=await request(alice,endpoint(),'POST',{attachment,body:'Synthetic voice caption',disappearing:'after_read',expirationDurationSeconds:0});
 assert.equal(sent.status,201,JSON.stringify(sent.data));const id=sent.data.message.id;
 const before=await request(bob,endpoint());assert.deepEqual(before.data.messages.find((m:any)=>m.id===id).attachment,attachment);
 const untouched=await db.message.findUniqueOrThrow({where:{id}});assert.equal(untouched.deletedAt,null);assert.equal(untouched.readAt,null);
 const acknowledged=await request(bob,'/conversations/'+conversation+'/read','PATCH',{visibleInForeground:true});assert.equal(acknowledged.status,200);
 const after=await request(bob,endpoint()),expired=after.data.messages.find((m:any)=>m.id===id);
 assert.equal(expired.isTombstone,true);assert.equal(expired.attachment,null);assert.equal(expired.body,'');assert.equal(expired.attachmentExpirationState,'deleted');
 const stored=await db.message.findUniqueOrThrow({where:{id}});assert.ok(stored.deletedAt);assert.equal(stored.ciphertext.includes(attachment.payloadBase64),false);assert.equal(stored.ciphertext.includes(attachment.fileName),false);
});

test('audio support cannot bypass a native-encryption-required conversation',async()=>{
 const count=await db.message.count(),attachment=packet('audio','voice.m4a','audio/mp4',Buffer.from('Synthetic native gate check'));
 const protectedConversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,participants:{create:[{userId:alice},{userId:bob}]}}});
 const rejected=await request(alice,'/conversations/'+protectedConversation.id+'/messages','POST',{attachment});
 assert.equal(rejected.status,409);assert.equal(rejected.data.error,'native_e2ee_required');assert.equal(await db.message.count(),count);
});

test('selected visible reads do not consume a pending file and empty selection never reads all',async()=>{
 const channel=await db.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:0,participants:{create:[{userId:alice},{userId:bob}]}}});
 const path='/conversations/'+channel.id;
 const text=await request(alice,path+'/messages','POST',{body:'Visible synthetic text'});
 const attachment=packet('file','read-after-opening.txt','text/plain',Buffer.from('Synthetic unopened file '+randomUUID()));
 const file=await request(alice,path+'/messages','POST',{attachment});
 assert.equal(text.status,201);assert.equal(file.status,201);
 const visible=await request(bob,path+'/messages');assert.equal(visible.data.messages.length,2);
 const textRead=await request(bob,path+'/read','PATCH',{visibleInForeground:true,messageIds:[text.data.message.id]});
 assert.equal(textRead.status,200);assert.equal(textRead.data.acknowledged,1);
 const empty=await request(bob,path+'/read','PATCH',{visibleInForeground:true,messageIds:[]});assert.equal(empty.status,200);assert.equal(empty.data.acknowledged,0);
 const pending=await db.message.findUniqueOrThrow({where:{id:file.data.message.id}});assert.equal(pending.deletedAt,null);assert.equal(pending.readAt,null);
 const pendingReceipt=await db.messageReceipt.findFirstOrThrow({where:{messageId:pending.id,userId:bob}});assert.equal(pendingReceipt.readAt,null);assert.equal(pendingReceipt.status,'delivered');
 const fetched=await request(bob,path+'/messages');assert.equal(fetched.data.messages.find((m:any)=>m.id===text.data.message.id).isTombstone,true);
 assert.deepEqual(fetched.data.messages.find((m:any)=>m.id===pending.id).attachment,attachment);
 const opened=await request(bob,path+'/read','PATCH',{visibleInForeground:true,messageIds:[pending.id]});assert.equal(opened.status,200);assert.equal(opened.data.acknowledged,1);
 assert.ok((await db.message.findUniqueOrThrow({where:{id:pending.id}})).deletedAt);
});

test('selected read acknowledgments are bounded, strictly validated, participant scoped and backward compatible',async()=>{
 const channel=await db.conversation.create({data:{type:'direct',expirationMode:'after_read',expirationDurationSeconds:0,participants:{create:[{userId:alice},{userId:bob}]}}});
 const path='/conversations/'+channel.id;
 const sent=await request(alice,path+'/messages','POST',{body:'Synthetic read-guard message'});assert.equal(sent.status,201);const id=sent.data.message.id;
 for(const body of [
  {visibleInForeground:false,messageIds:[id]},
  {visibleInForeground:true,messageIds:['not-a-uuid']},
  {visibleInForeground:true,messageIds:Array.from({length:101},()=>randomUUID())},
  {visibleInForeground:true,messageIds:[id,id.toUpperCase()]},
  {visibleInForeground:true,messageIds:[id],readAll:true}
 ])assert.equal((await request(bob,path+'/read','PATCH',body)).status,404);
 assert.equal((await request(outsider,path+'/read','PATCH',{visibleInForeground:true,messageIds:[id]})).status,404);
 const own=await request(alice,path+'/read','PATCH',{visibleInForeground:true,messageIds:[id]});assert.equal(own.data.acknowledged,0);
 const wrongThread=await request(bob,'/conversations/'+conversation+'/read','PATCH',{visibleInForeground:true,messageIds:[id]});assert.equal(wrongThread.data.acknowledged,0);
 const unknown=await request(bob,path+'/read','PATCH',{visibleInForeground:true,messageIds:[randomUUID()]});assert.equal(unknown.data.acknowledged,0);
 assert.equal((await db.messageReceipt.findFirstOrThrow({where:{messageId:id,userId:bob}})).readAt,null);
 assert.equal((await db.message.findUniqueOrThrow({where:{id}})).deletedAt,null);
 // Older clients that omit messageIds keep their existing read-all behavior.
 const legacy=await request(bob,path+'/read','PATCH',{visibleInForeground:true});assert.equal(legacy.status,200);assert.equal(legacy.data.acknowledged,1);
 assert.ok((await db.message.findUniqueOrThrow({where:{id}})).deletedAt);
});
