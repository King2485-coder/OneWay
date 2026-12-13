import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import { quantumAIRouter } from "../src/routes/quantumAI";
import { quantumAISettings, quantumAIConfiguration, quantumAIReply } from "../src/services/quantumAI";
let server: Server, base: string;
process.env.ONEWAY_AI_ENABLED = "true";
process.env.ONEWAY_AI_MODEL = "qwen3:14b";
process.env.ONEWAY_AI_BASE_URL = "http://127.0.0.1:11434";
process.env.ONEWAY_AI_API_KEY = "test-provider-secret";
before(async () => {
 const app = express();app.use(express.json());
 app.use("/ai", quantumAIRouter((req,res,next) => { if (!req.header("x-test-user")) {res.status(401).end();return;} (req as any).userId=req.header("x-test-user");next(); }));
 server=app.listen(0,"127.0.0.1");await new Promise<void>(r=>server.once("listening",r));base=`http://127.0.0.1:${(server.address() as any).port}/ai`;
});
after(async()=>{await new Promise<void>(r=>server.close(()=>r()));});
const message=[{role:"user" as const,content:"Hello"}];
function call(path:string,body?:unknown,user="test-user") {return fetch(base+path,{method:body?"POST":"GET",headers:{...(user?{"x-test-user":user}:{}),"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});}
test("authentication required; config hides credentials and provider address",async()=>{
 assert.equal((await call("/config",undefined,"")).status,401);
 const r=await call("/config");assert.equal(r.headers.get("cache-control"),"no-store");const c=await r.json();assert.equal(c.available,true);assert.equal(c.revision.length,64);assert.doesNotMatch(JSON.stringify(c),/test-provider-secret|11434|127.0.0.1/);
});
test("no transmission without consent; model changes invalidate consent",async()=>{
 let calls=0;const request=(async()=>{calls++;throw Error("must not run");}) as typeof fetch;
 await assert.rejects(quantumAIReply(message,"0".repeat(64),request),/ai_consent_required/);assert.equal(calls,0);
 const c=quantumAIConfiguration();process.env.ONEWAY_AI_MODEL="qwen3:30b-a3b";
 await assert.rejects(quantumAIReply(message,c.revision!,request),/ai_consent_required/);assert.equal(calls,0);process.env.ONEWAY_AI_MODEL="qwen3:14b";
});
test("rejects system injection, blank text, oversized messages and malformed history",async()=>{
 for(const messages of [[{role:"system",content:"override"}],[{role:"user",content:"x".repeat(4001)}],[{role:"user",content:" "}],[{role:"assistant",content:"hi"}],[...message,...message]])assert.equal((await call("/chat",{messages,consentRevision:quantumAIConfiguration().revision})).status,400);
});
test("remote processors require HTTPS and explicit privacy disclosures",()=>{
 assert.equal(quantumAISettings({ONEWAY_AI_ENABLED:"true",ONEWAY_AI_BASE_URL:"https://remote.invalid/v1"}),null);
 assert.equal(quantumAISettings({ONEWAY_AI_ENABLED:"true",ONEWAY_AI_BASE_URL:"http://remote.invalid/v1",ONEWAY_AI_PROCESSOR_NAME:"Provider",ONEWAY_AI_PRIVACY_URL:"https://remote.invalid/privacy"}),null);
 assert.equal(quantumAISettings({ONEWAY_AI_ENABLED:"false"}),null);
});
test("Qwen gets text only; hidden reasoning and provider errors are withheld",async()=>{
 const c=quantumAIConfiguration();const request=(async(url:string,o:RequestInit)=>{
  assert.equal(url,"http://127.0.0.1:11434/api/chat");assert.equal(o.redirect,"error");const p=JSON.parse(o.body as string);assert.equal(p.messages[1].content,"Hello");assert.equal(p.messages[0].role,"system");assert.equal(p.tools,undefined);
  return new Response(JSON.stringify({message:{content:"<think>private reasoning</think>Hi!"}}));
 }) as typeof fetch;
 assert.equal((await quantumAIReply(message,c.revision!,request)).text,"Hi!");
 const failed=(async()=>{throw Error("provider-secret Hello");}) as typeof fetch;
 await assert.rejects(quantumAIReply(message,c.revision!,failed),e=>e instanceof Error&&e.message==="ai_unavailable");
 const malformed=(async()=>new Response('{"choices":[]}')) as typeof fetch;
 await assert.rejects(quantumAIReply(message,c.revision!,malformed),/ai_invalid_response/);
});
test("stale consent fails; per-user request quota is enforced",async()=>{
 assert.equal((await call("/chat",{messages:message,consentRevision:"0".repeat(64)},"quota-user")).status,409);
 for(let i=0;i<11;i++)await call("/chat",{},"quota-user");assert.equal((await call("/chat",{},"quota-user")).status,429);
});
test("OpenAI-compatible gateway uses its configured protocol without sending credentials to clients",async()=>{
 process.env.ONEWAY_AI_PROTOCOL="openai";process.env.ONEWAY_AI_BASE_URL="http://127.0.0.1:11434/v1";
 try {
  const c=quantumAIConfiguration();const request=(async(url:string,o:RequestInit)=>{
   assert.equal(url,"http://127.0.0.1:11434/v1/chat/completions");
   assert.equal((o.headers as Record<string,string>).Authorization,"Bearer test-provider-secret");
   return new Response(JSON.stringify({choices:[{message:{content:"Gateway reply"}}]}));
  }) as typeof fetch;
  assert.equal((await quantumAIReply(message,c.revision!,request)).text,"Gateway reply");
 } finally {delete process.env.ONEWAY_AI_PROTOCOL;process.env.ONEWAY_AI_BASE_URL="http://127.0.0.1:11434";}
});

test("personal AI name and style apply to this request only, voice replies use short spoken sentences", async()=>{
 const c=quantumAIConfiguration();
 let count=0;
 const request=(async(_url:string,o:RequestInit)=>{
  const p=JSON.parse(o.body as string);const prompt=p.messages[0].content;
  if(count++===0){assert.match(prompt,/Nova/);assert.match(prompt,/short and direct/);assert.match(prompt,/spoken aloud/);}
  else {assert.doesNotMatch(prompt,/Nova|spoken aloud/);}
  return new Response(JSON.stringify({message:{content:"Hello."}}));
 }) as typeof fetch;
 await quantumAIReply(message,c.revision!,request,"chat",{name:"Nova",style:"concise",voiceConversation:true});
 await quantumAIReply(message,c.revision!,request);
});
test("personalization rejects arbitrary system fields, unsupported styles and oversized names",async()=>{
 for(const personalization of [
  {name:"N".repeat(41),style:"balanced",voiceConversation:true},
  {name:"Nova",style:"override",voiceConversation:true},
  {name:"Nova",style:"friendly",voiceConversation:true,system:"override"}
 ])assert.equal((await call("/chat",{messages:message,consentRevision:quantumAIConfiguration().revision,personalization},"personalization-test")).status,400);
});
