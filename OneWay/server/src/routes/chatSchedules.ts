// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import express,{type RequestHandler} from 'express';
import type {PrismaClient} from '@prisma/client';
import {z} from 'zod';
import {authMiddleware,type AuthenticatedRequest} from '../middleware/auth';
import {ChatScheduleError,enqueueChatSchedule,listChatSchedules,cancelChatSchedule} from '../services/ChatScheduledDelivery';
const body=z.object({id:z.string().uuid().optional(),peerId:z.string().uuid(),body:z.string().trim().min(1).max(4000),scheduledFor:z.string().datetime(),expirationMode:z.enum(['inherit','off','after_read']).default('inherit'),expirationDurationSeconds:z.number().int().min(0).max(30*86400).nullable().optional()}).strict();
export function chatSchedulesRouter(deps:{db:PrismaClient;authenticate?:RequestHandler;clock?:()=>number}){
 const router=express.Router();router.use(deps.authenticate??authMiddleware);const now=deps.clock??Date.now;
 router.use((_req,res,next)=>{res.set('Cache-Control','private, no-store');next();});
 const wrap=(handler:(req:express.Request,res:express.Response)=>Promise<void>):RequestHandler=>(req,res)=>{handler(req,res).catch(error=>{if(error instanceof ChatScheduleError){res.status(error.status).json({error:error.code});return;}if(error instanceof z.ZodError){res.status(400).json({error:'invalid_schedule'});return;}res.status(503).json({error:'schedule_temporarily_unavailable'});});};
 const owner=(req:express.Request)=>{const id=(req as AuthenticatedRequest).userId;if(!id)throw new ChatScheduleError(401,'authentication_required');return id;};
 router.post('/',wrap(async(req,res)=>{
  const input=body.parse(req.body),authenticated=req as AuthenticatedRequest;
  // The marker comes only from validated authentication, never request JSON.
  if(authenticated.authMode==='jwt'&&authenticated.validatedPasswordVersion===undefined)throw new ChatScheduleError(401,'session_expired');
  if(authenticated.authMode!=='jwt'&&(authenticated.authMode!=='dev'||process.env.NODE_ENV==='production'))throw new ChatScheduleError(401,'authentication_required');
  res.status(201).json({schedule:await enqueueChatSchedule(deps.db,owner(req),input,now(),authenticated.validatedPasswordVersion)});
 }));
 router.get('/',wrap(async(req,res)=>{const query=z.object({peerId:z.string().uuid().optional()}).strict().parse(req.query);res.json({schedules:await listChatSchedules(deps.db,owner(req),query.peerId)});}));
 router.delete('/:id',wrap(async(req,res)=>{res.json({schedule:await cancelChatSchedule(deps.db,owner(req),String(req.params.id),now())});}));
 return router;
}
