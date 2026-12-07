// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';
import express from 'express';import jwt from 'jsonwebtoken';import bcrypt from 'bcryptjs';import {PrismaClient} from '@prisma/client';
const folder=mkdtempSync(join(tmpdir(),'oneway-wallet-workspace-')),database='file:'+join(folder,'synthetic.db'),secret=randomBytes(48).toString('hex');
process.env.NODE_ENV='test';process.env.DATABASE_URL=database;process.env.JWT_SECRET=secret;process.env.JWT_AUTH_REQUIRED='true';
process.env.FIELD_ENCRYPTION_ENABLED='true';process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64=randomBytes(32).toString('base64');
delete process.env.ONEWAY_DWOLLA_SANDBOX_SETUP_ENABLED;
const db=new PrismaClient({datasources:{db:{url:database}}});
let server:ReturnType<express.Express['listen']>,base='';
const calls:string[]=[],pushes:{owner:string;id:string}[]=[],customers=new Map<string,string>(),banks=new Map<string,{id:string;type:string;name:string;status:string;removed:boolean}[]>();
let ambiguous=false,pushFails=false,nextStatus='verified';
const statuses=new Map<string,string>(),sessions=new Map<string,string>();
const questions=Array.from({length:4},(_,i)=>({id:String(i+1),text:'Fictional identity question '+(i+1),answers:[{id:'a',text:'Fictional answer'},{id:'b',text:'None of these'}]}));
const provider={environment:'sandbox' as const,accountId:randomUUID(),
 async verifyAccountBinding(){calls.push('binding');return {environment:'sandbox' as const,accountId:this.accountId};},
 async createPersonalCustomer(input:any){calls.push('createCustomer');if(ambiguous)throw Error('simulated lost response');const id=randomUUID();customers.set(id,input.correlationId);statuses.set(id,nextStatus);return id;},
 async getCustomer(id:string){calls.push('getCustomer');if(!customers.has(id))throw Error('synthetic missing customer');return {id,correlationId:customers.get(id)!,status:statuses.get(id)??'verified',type:'personal'};},
 async createBankAccount(customerId:string,_input:any){calls.push('createBank');const id=randomUUID();banks.set(customerId,[{id,type:'bank',status:'unverified',name:'Fictional checking',removed:false}]);return id;},
 async updatePersonalCustomer(id:string,_input:any){calls.push('updateCustomer');statuses.set(id,'verified');},
 async startIdentityQuestions(customerId:string){calls.push('startQuestions');const id=randomUUID();sessions.set(id,customerId);return id;},
 async getIdentityQuestions(id:string){assert.ok(sessions.has(id));return structuredClone(questions);},
 async answerIdentityQuestions(id:string,_answers:any){calls.push('answerQuestions');statuses.set(sessions.get(id)!,'verified');},
 async uploadIdentityDocument(id:string,_data:any,_mime:any,_type:any){calls.push('uploadDocument');statuses.set(id,'document');return randomUUID();},
 async removeBankAccount(id:string){calls.push('removeBank');for(const list of banks.values())for(const bank of list)if(bank.id===id)bank.removed=true;},
 async listFundingSources(customerId:string){calls.push('listBanks');return structuredClone(banks.get(customerId)??[]);},
 async initiateBankVerification(_id:string){calls.push('startMicroDeposits');},
 async verifyBankAmounts(id:string,amounts:[number,number]){calls.push('verifyMicroDeposits');assert.deepEqual(amounts,[1,2]);for(const list of banks.values())for(const bank of list)if(bank.id===id)bank.status='verified';},
};
const body=()=>({id:randomUUID(),firstName:'Fictional',lastName:'Tester',email:randomUUID()+'@synthetic.invalid',dateOfBirth:'1990-01-01',address1:'1 Fictional Test Road',city:'Phoenix',state:'AZ',postalCode:'85001',ssn:'1111',consent:true,disclosureVersion:'sandbox-wallet-v1'});
const request=async(owner:string,path='',method='GET',packet?:unknown)=>{
 const r=await fetch(base+path,{method,headers:{'content-type':'application/json',...(owner?{authorization:'Bearer '+jwt.sign({sub:owner},secret,{expiresIn:3600})}:{})},body:packet===undefined?undefined:JSON.stringify(packet)});
 return {status:r.status,data:await r.json(),cache:r.headers.get('cache-control')};
};
async function user(){const id=randomUUID();await db.user.create({data:{id,displayName:'Fictional owner',passwordHash:await bcrypt.hash('test-password-only',4)}});return id;}
before(async()=>{
 writeFileSync(join(folder,'synthetic.db'),'');
 const result=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema','prisma/schema.prisma'],{env:process.env,encoding:'utf8'});assert.equal(result.status,0,result.stderr);
 global.__prisma=db;
 const {financialAccountAuth}=await import('../src/middleware/financialAccountAuth');const {walletWorkspaceRouter}=await import('../src/routes/walletWorkspace');
 const {walletFinancialErrorBoundary}=await import('../src/services/wallet/WalletFinancialRouter');
 const app=express();app.use(express.json({limit:'64kb'}));app.use(financialAccountAuth);app.use((_req,res,next)=>{res.set('Cache-Control','private, no-store');next();});
 app.use('/workspace',walletWorkspaceRouter(db,Date.now,()=>provider,async(owner,id)=>{if(pushFails)throw Error('synthetic push rejection');pushes.push({owner,id});}));
 app.use('/closed',walletWorkspaceRouter(db));app.use(walletFinancialErrorBoundary);
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+(server.address() as any).port;
});
after(async()=>{if(server){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}await db.$disconnect();delete global.__prisma;rmSync(folder,{recursive:true,force:true});});
async function setup(owner:string){
 let r=await request(owner,'/workspace/verification','POST',body());assert.equal(r.status,200,JSON.stringify(r.data));
 r=await request(owner,'/workspace/banks','POST',{id:randomUUID(),routingNumber:'222371863',accountNumber:'123456789',bankAccountType:'checking',name:'Fictional checking'});assert.equal(r.status,200,JSON.stringify(r.data));
 const bankId=r.data.workspace.banks[0].id;
 assert.equal((await request(owner,'/workspace/banks/'+bankId+'/verification','POST',{id:randomUUID()})).status,200);
 r=await request(owner,'/workspace/banks/'+bankId+'/verification','POST',{id:randomUUID(),amounts:[1,2]});assert.equal(r.status,200,JSON.stringify(r.data));return r.data.workspace;
}
test('workspace requires genuine authentication and default setup admission is closed',async()=>{
 assert.equal((await request('','/workspace')).status,401);
 const owner=await user(),r=await request(owner,'/closed');assert.equal(r.status,200);assert.equal(r.data.workspace.setupAvailable,false);assert.equal(r.data.workspace.moneyExecutionEnabled,false);assert.equal(r.cache,'private, no-store');
 const before=calls.length;assert.equal((await request(owner,'/closed/verification','POST',body())).status,503);assert.equal(calls.length,before);
});
test('fictional identity, bank micro-deposits, review and approval run without a transfer',async()=>{
 const owner=await user(),peer=await user();await setup(owner);await setup(peer);
 for(const [userId,contactUserId]of [[owner,peer],[peer,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 const id=randomUUID(),input={id,recipientUserId:peer,amountMinor:1234};
 let r=await request(owner,'/workspace/payments','POST',input);assert.equal(r.status,200,JSON.stringify(r.data));
 const review=r.data.workspace.approvals[0];assert.equal(review.status,'review');assert.equal(review.amountMinor,1234);
 assert.equal((await request(owner,'/workspace/payments','POST',{...input,amountMinor:99})).status,409);
 assert.equal((await request(peer,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'})).status,409);
 assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'wrong'})).status,403);
 r=await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'});assert.equal(r.status,200,JSON.stringify(r.data));
 assert.equal(r.data.workspace.approvals[0].status,'approved_disabled');assert.equal(r.data.workspace.requiresFreshApprovalWhenTransfersOpen,true);assert.equal(r.data.workspace.moneyExecutionEnabled,false);
 assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'})).status,409);
 assert.equal((await request(owner,'/workspace/payments/'+id+'/cancel','POST',{})).data.workspace.approvals[0].status,'canceled');
 const raw=(await db.$queryRawUnsafe<any[]>('SELECT * FROM "WalletWorkspaceV1" WHERE "ownerId"=?',owner))[0];
 for(const pii of ['Fictional Test Road','1111','123456789','222371863','test-password-only'])assert.equal(raw.sealedState.includes(pii),false);
 const {decryptJson}=await import('../src/services/privacy/EncryptionService');
 const retained=JSON.stringify(decryptJson(raw.sealedState,{domain:'OneWay.WalletWorkspace.1',id:owner,owner,field:'state'}));
 for(const field of ['ssn','dateOfBirth','accountNumber','routingNumber','password'])assert.equal(retained.includes('"'+field+'"'),false);
 assert.equal(await db.order.count(),0);assert.equal(calls.some(name=>/transfer|sendMoney/.test(name)),false);
});
test('strict forms reject consent omission, raw customer retargeting, invalid cents and foreign banks',async()=>{
 const owner=await user();for(const changed of [{consent:false},{customerId:randomUUID()},{ssn:'invalid'},{dateOfBirth:'1990-02-30'}])assert.equal((await request(owner,'/workspace/verification','POST',{...body(),...changed})).status,400);
 const before=calls.length;assert.equal((await request(owner,'/workspace/banks','POST',{id:randomUUID(),routingNumber:'222371863',accountNumber:'123456789',bankAccountType:'checking',name:'x'.repeat(51)})).status,400);assert.equal(calls.length,before);
 await setup(owner);
 assert.equal((await request(owner,'/workspace/banks/'+randomUUID()+'/verification','POST',{id:randomUUID(),amounts:[1,2]})).status,404);
 assert.equal((await request(owner,'/workspace/payments','POST',{id:randomUUID(),recipientUserId:randomUUID(),amountMinor:1.2})).status,400);
});
test('lost setup responses block a second submission and never claim identity verification',async()=>{
 const owner=await user(),packet=body();ambiguous=true;
 try{assert.equal((await request(owner,'/workspace/verification','POST',packet)).data.error,'wallet_setup_result_unknown');}
 finally{ambiguous=false;}
 const before=calls.filter(n=>n==='createCustomer').length;
 assert.equal((await request(owner,'/workspace/verification','POST',body())).status,409);
 assert.equal(calls.filter(n=>n==='createCustomer').length,before);
 const state=(await request(owner,'/workspace')).data.workspace;assert.equal(state.verification,'not_started');assert.equal(state.setupOperationPending,true);
});
test('notifications are persistent, owner scoped, opt-in and retried after delivery failure',async()=>{
 const owner=await user(),other=await user();let r=await request(owner,'/workspace/notifications','PATCH',{pushEnabled:true});assert.equal(r.status,200);
 pushFails=true;try{await setup(owner);}finally{pushFails=false;}
 const serviceModule=await import('../src/services/wallet/WalletWorkspace'),restarted=new PrismaClient({datasources:{db:{url:database}}});
 try{const service=new serviceModule.WalletWorkspaceService(restarted,()=>provider,Date.now,async(owner,id)=>{pushes.push({owner,id});});await service.deliver(owner,null);}
 finally{await restarted.$disconnect();}
 r=await request(owner,'/workspace');assert.ok(r.data.workspace.notifications.length>=4);assert.ok(pushes.some(v=>v.owner===owner));
 const n=r.data.workspace.notifications[0];assert.deepEqual(Object.keys(n).sort(),['createdAt','id','kind','read']);
 assert.equal((await request(other,'/workspace/notifications/'+n.id+'/read','POST',{})).status,404);
 assert.equal((await request(owner,'/workspace/notifications/'+n.id+'/read','POST',{})).data.workspace.notifications[0].read,true);
 assert.equal((await request(owner,'/workspace/notifications','PATCH',{pushEnabled:false})).data.workspace.pushEnabled,false);
});

test('additional identity questions are scoped, exact, ephemeral and cannot verify a different owner',async()=>{
 const owner=await user(),other=await user();nextStatus='kba';
 try{assert.equal((await request(owner,'/workspace/verification','POST',body())).status,200);}finally{nextStatus='verified';}
 let r=await request(owner,'/workspace/verification/questions','POST',{id:randomUUID()});assert.equal(r.status,200,JSON.stringify(r.data));
 assert.equal(r.data.workspace.identityQuestions.length,4);
 const answers=questions.map(q=>({questionId:q.id,answerId:'a'}));
 assert.equal((await request(other,'/workspace/verification/answers','POST',{id:randomUUID(),answers})).status,409);
 assert.equal((await request(owner,'/workspace/verification/answers','POST',{id:randomUUID(),answers:answers.map(a=>({...a,answerId:'foreign'}))})).status,400);
 r=await request(owner,'/workspace/verification/answers','POST',{id:randomUUID(),answers});assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(r.data.workspace.verification,'verified');assert.deepEqual(r.data.workspace.identityQuestions,[]);
 const rows=await db.$queryRawUnsafe<any[]>('SELECT "sealedState" FROM "WalletWorkspaceV1" WHERE "ownerId"=?',owner);
 assert.equal(rows[0].sealedState.includes('Fictional identity question'),false);
});

test('identity retry updates the bound customer and document upload does not falsely claim approval',async()=>{
 const owner=await user();nextStatus='retry';try{await request(owner,'/workspace/verification','POST',body());}finally{nextStatus='verified';}
 const original=[...customers.entries()].find(([,id])=>id===owner)![0],before=calls.filter(c=>c==='createCustomer').length;
 assert.equal((await request(owner,'/workspace/verification','POST',body())).data.workspace.verification,'verified');assert.equal(calls.filter(c=>c==='createCustomer').length,before);
 statuses.set(original,'document');await request(owner,'/workspace/refresh','POST',{});
 const data=Buffer.from('%PDF-1.7 fictional identity test').toString('base64'),input={id:randomUUID(),data,mime:'application/pdf',documentType:'license',consent:true};
 assert.equal((await request(owner,'/workspace/verification/document','POST',{...input,data:Buffer.from('not a PDF').toString('base64')})).status,400);
 const r=await request(owner,'/workspace/verification/document','POST',input);assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(r.data.workspace.verification,'document');assert.equal(r.data.workspace.moneyExecutionEnabled,false);
});

test('identity and bank fields are redacted before structured logging',async()=>{
 const {redactSensitiveObject}=await import('../src/lib/privacy/redaction');
 const sensitive={ssn:'9876',dateOfBirth:'1990-01-01',accountNumber:'123456789',routingNumber:'222371863',documentData:'fictional-private-document',answers:[{questionId:'1',answerId:'2'}]};
 const output=JSON.stringify(redactSensitiveObject({request:{details:sensitive}}));for(const value of Object.values(sensitive).filter(v=>typeof v==='string'))assert.equal(output.includes(value as string),false);
});

test('password attempts are durable and removal of a bank invalidates its pending review',async()=>{
 const owner=await user(),peer=await user();await setup(owner);await setup(peer);
 for(const [userId,contactUserId]of [[owner,peer],[peer,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 const id=randomUUID();let r=await request(owner,'/workspace/payments','POST',{id,recipientUserId:peer,amountMinor:100});const review=r.data.workspace.approvals[0];
 for(let i=0;i<5;i++)assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'wrong'})).status,403);
 assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'})).status,429);
 const bankId=(await request(owner,'/workspace')).data.workspace.banks[0].id;
 r=await request(owner,'/workspace/banks/'+bankId+'/remove','POST',{id:randomUUID()});assert.equal(r.status,200);assert.deepEqual(r.data.workspace.banks,[]);assert.equal(r.data.workspace.approvals[0].status,'canceled');
 assert.equal((await request(peer,'/workspace/banks/'+bankId+'/remove','POST',{id:randomUUID()})).status,404);
});

test('an account epoch change or contact removal invalidates pending approval instead of preserving authority',async()=>{
 const owner=await user(),peer=await user();await setup(owner);await setup(peer);
 for(const [userId,contactUserId]of [[owner,peer],[peer,owner]])await db.oneWayContact.create({data:{userId,contactUserId,status:'connected'}});
 const id=randomUUID(),r=await request(owner,'/workspace/payments','POST',{id,recipientUserId:peer,amountMinor:100});const review=r.data.workspace.approvals[0];
 await db.oneWayContact.delete({where:{userId_contactUserId:{userId:peer,contactUserId:owner}}});
 assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'})).status,409);
 await db.user.update({where:{id:owner},data:{passwordChangedAt:new Date()}});
 assert.equal((await request(owner,'/workspace')).status,401);
 assert.equal((await request(owner,'/workspace/payments/'+id+'/approve','POST',{digest:review.digest,password:'test-password-only'})).status,401);
});
