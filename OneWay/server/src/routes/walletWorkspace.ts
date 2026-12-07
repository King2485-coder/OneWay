// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type {PrismaClient} from '@prisma/client';
import type {AuthenticatedRequest} from '../middleware/auth';
import {z} from 'zod';
import {WalletWorkspaceService,WalletWorkspaceError,type WalletSetupProvider} from '../services/wallet/WalletWorkspace';
import {WalletRequestError} from '../services/wallet/WalletMoneyRequests';
import {walletFinancialRouter} from '../services/wallet/WalletFinancialRouter';
import type {Request,Response,NextFunction} from 'express';
import type {WalletSandboxExecution} from '../services/wallet/WalletSandboxPayments';
const id=z.string().uuid().transform(v=>v.toLowerCase());
const operation=z.object({id});
const text=(max:number)=>z.string().trim().min(1).max(max);
const verification=operation.extend({firstName:text(100),lastName:text(100),email:z.string().email().max(254),
 dateOfBirth:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v),
 address1:text(200),city:text(100),state:z.string().regex(/^[A-Z]{2}$/),postalCode:z.string().regex(/^\d{5}(-\d{4})?$/),
 ssn:z.string().regex(/^(\d{4}|\d{9})$/),consent:z.literal(true),disclosureVersion:z.literal('sandbox-wallet-v1')}).strict();
const bank=operation.extend({routingNumber:z.string().regex(/^\d{9}$/).refine(v=>{const d=[...v].map(Number);return d.some(n=>n!==0)&&(3*(d[0]+d[3]+d[6])+7*(d[1]+d[4]+d[7])+d[2]+d[5]+d[8])%10===0;}),accountNumber:z.string().regex(/^\d{4,17}$/),
 bankAccountType:z.enum(['checking','savings']),name:text(50)}).strict();
function parse<T>(schema:z.ZodType<T>,req:Request):T{const result=schema.safeParse(req.body??{});if(!result.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');return result.data;}
// Mounted only beneath the Wallet's financialAccountAuth middleware.
export function walletWorkspaceRouter(db:PrismaClient,clock=Date.now,providerFor?: (ownerId:string)=>WalletSetupProvider|null,
 push?:(ownerId:string,noticeId:string)=>Promise<void>,execution?:WalletSandboxExecution){
 const router=walletFinancialRouter(),service=new WalletWorkspaceService(db,providerFor,clock,push,execution);
 const auth=(req:Request)=>{const a=req as AuthenticatedRequest;if(a.authMode!=='jwt'||a.validatedPasswordVersion===undefined)throw new WalletWorkspaceError(401,'financial_account_sign_in_required');return a;};
 router.get('/',async(req,res)=>{const a=auth(req);res.json({ok:true,workspace:await service.snapshot(a.userId,a.validatedPasswordVersion!)});});
 router.post('/refresh',async(req,res)=>{parse(z.object({}).strict(),req);const a=auth(req);await service.deliver(a.userId,a.validatedPasswordVersion!);res.json({ok:true,workspace:await service.refresh(a.userId,a.validatedPasswordVersion!)});});
 router.post('/verification',async(req,res)=>{const {id,consent,disclosureVersion,...input}=parse(verification,req),a=auth(req);
  res.json({ok:true,workspace:await service.verifyIdentity(a.userId,a.validatedPasswordVersion!,id,input)});});
 router.post('/verification/questions',async(req,res)=>{const input=parse(operation.strict(),req),a=auth(req);res.json({ok:true,workspace:await service.startQuestions(a.userId,a.validatedPasswordVersion!,input.id)});});
 router.post('/verification/answers',async(req,res)=>{const key=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),input=parse(operation.extend({answers:z.array(z.object({questionId:key,answerId:key}).strict()).length(4)}).strict(),req),a=auth(req);
  res.json({ok:true,workspace:await service.answerQuestions(a.userId,a.validatedPasswordVersion!,input.id,input.answers)});});
 router.post('/verification/document',async(req,res)=>{const input=parse(operation.extend({data:z.string().min(4).max(7000000).regex(/^[A-Za-z0-9+/]*={0,2}$/),mime:z.enum(['image/jpeg','image/png','application/pdf']),documentType:z.enum(['passport','license','idCard','other']),consent:z.literal(true)}).strict(),req),a=auth(req);
  const data=Buffer.from(input.data,'base64'),validType=input.mime==='application/pdf'?data.subarray(0,5).toString()==='%PDF-':input.mime==='image/png'?data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):data[0]===255&&data[1]===216&&data[2]===255;
  if(data.length<4||data.length>5*1024*1024||data.toString('base64')!==input.data||!validType)throw new WalletWorkspaceError(400,'wallet_document_invalid');
  res.json({ok:true,workspace:await service.uploadDocument(a.userId,a.validatedPasswordVersion!,input.id,data,input.mime,input.documentType)});});
 router.post('/banks',async(req,res)=>{const {id,...input}=parse(bank,req),a=auth(req);res.json({ok:true,workspace:await service.linkBank(a.userId,a.validatedPasswordVersion!,id,input)});});
 router.post('/banks/:bankId/verification',async(req,res)=>{const input=parse(operation.extend({amounts:z.tuple([z.number().int().min(1).max(99),z.number().int().min(1).max(99)]).optional()}).strict(),req),a=auth(req);
  const bankId=id.safeParse(req.params.bankId);if(!bankId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.bankVerification(a.userId,a.validatedPasswordVersion!,input.id,bankId.data,input.amounts)});});
 router.post('/banks/:bankId/remove',async(req,res)=>{const input=parse(operation.strict(),req),a=auth(req),bankId=id.safeParse(req.params.bankId);if(!bankId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.removeBank(a.userId,a.validatedPasswordVersion!,input.id,bankId.data)});});
 router.post('/requests/:requestId/review',async(req,res)=>{const input=parse(operation.strict(),req),a=auth(req),requestId=id.safeParse(req.params.requestId);
  if(!requestId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.prepareRequestPayment(a.userId,a.validatedPasswordVersion!,requestId.data,input.id)});});
 router.post('/payments',async(req,res)=>{const input=parse(operation.extend({recipientUserId:id,amountMinor:z.number().int().min(1).max(1000000)}).strict(),req),a=auth(req);
  res.json({ok:true,workspace:await service.preparePayment(a.userId,a.validatedPasswordVersion!,input)});});
 router.post('/payments/:paymentId/approve',async(req,res)=>{const input=parse(z.object({digest:z.string().regex(/^[a-f0-9]{64}$/),password:z.string().min(1).max(200),executeSandbox:z.boolean().optional()}).strict(),req),a=auth(req);
  const paymentId=id.safeParse(req.params.paymentId);if(!paymentId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.approvePayment(a.userId,a.validatedPasswordVersion!,paymentId.data,input.digest,input.password,input.executeSandbox===true)});});
 router.post('/payments/:paymentId/cancel',async(req,res)=>{parse(z.object({}).strict(),req);const a=auth(req),paymentId=id.safeParse(req.params.paymentId);if(!paymentId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.cancelPayment(a.userId,a.validatedPasswordVersion!,paymentId.data)});});
 router.patch('/notifications',async(req,res)=>{const input=parse(z.object({pushEnabled:z.boolean()}).strict(),req),a=auth(req);
  res.json({ok:true,workspace:await service.notificationPreferences(a.userId,a.validatedPasswordVersion!,input.pushEnabled)});});
 router.post('/notifications/:noticeId/read',async(req,res)=>{parse(z.object({}).strict(),req);const a=auth(req),noticeId=id.safeParse(req.params.noticeId);if(!noticeId.success)throw new WalletWorkspaceError(400,'wallet_form_invalid');
  res.json({ok:true,workspace:await service.markRead(a.userId,a.validatedPasswordVersion!,noticeId.data)});});
 router.use((error:unknown,_req:Request,res:Response,next:NextFunction)=>{if(error instanceof WalletWorkspaceError||error instanceof WalletRequestError){res.status(error.status).json({ok:false,error:error.code});return;}next(error);});
 return router;
}
