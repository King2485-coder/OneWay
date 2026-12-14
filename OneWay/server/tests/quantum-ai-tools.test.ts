import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import express from 'express';
import {quantumAIRouter} from '../src/routes/quantumAI';
import {quantumAIConfiguration} from '../src/services/quantumAI';
import {createHash} from 'node:crypto';
let server:any,base:string,directory:string;
const realFetch=global.fetch;
process.env.ONEWAY_AI_ENABLED='true';process.env.ONEWAY_AI_BASE_URL='http://127.0.0.1:11434';
process.env.ONEWAY_AI_DOCUMENT_PYTHON=process.env.ONEWAY_AI_DOCUMENT_PYTHON||path.join(os.homedir(),'.oneway/document-runtime/bin/python');
before(async()=>{
 directory=await mkdtemp(path.join(os.tmpdir(),'oneway-ai-tools-test-'));process.env.ONEWAY_AI_WORKSPACE_DIR=directory;
 global.fetch=(async(url:any,options:any)=>String(url)==='http://127.0.0.1:11434/api/chat'?new Response(JSON.stringify({message:{content:'# Test business\n\n## Welcome\nHelpful, accurate copy.\n\n## Services\nReview our services.\n\n## Contact\nAdd verified contact details.'}})):realFetch(url,options)) as typeof fetch;
 const app=express();app.use(express.json({limit:'10mb'}));app.use('/ai',quantumAIRouter((req,res,next)=>{const user=req.header('x-test-user');if(!user){res.status(401).end();return;}(req as any).userId=user;next();}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}/ai`;
});
after(async()=>{global.fetch=realFetch;await new Promise<void>(r=>server.close(r));await rm(directory,{recursive:true,force:true});});
async function call(user:string,url:string,body?:unknown){return realFetch(base+url,{method:body?'POST':'GET',headers:{'x-test-user':user,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});}
function revision(){return quantumAIConfiguration().revision!;}
async function result(user:string,job:any){for(let i=0;i<200;i++){const j=await call(user,'/jobs/'+job.id).then(r=>r.json());if(j.state!=='working')return j;await new Promise(r=>setTimeout(r,25));}throw Error('Job did not finish');}
let original:any,edited:any,website:any;
test('uploads require authentication and consent before copying any file',async()=>{
 const data=Buffer.from('Original private document').toString('base64');
 assert.equal((await call('','/files',{filename:'source.txt',data,consentRevision:revision()})).status,401);
 assert.equal((await call('alice','/files',{filename:'source.txt',data,consentRevision:'0'.repeat(64)})).status,409);
 const r=await call('alice','/files',{filename:'source.txt',data,consentRevision:revision()});assert.equal(r.status,201);original=await r.json();assert.equal(original.text,'Original private document');assert.equal(original.kind,'document');
 assert.doesNotMatch(JSON.stringify(original),/private-ai-workspaces|\/Users\/|metadata.json/);
});
test('artifacts and job inputs are isolated by account; forged signatures are rejected',async()=>{
 assert.equal((await call('bob',`/artifacts/${original.id}/content`)).status,404);
 assert.deepEqual(await call('bob','/artifacts').then(r=>r.json()),[]);
 assert.equal((await call('bob','/tools',{kind:'document',prompt:'rewrite',sourceId:original.id,consentRevision:revision()})).status,404);
 assert.equal((await call('alice','/files',{filename:'fake.png',data:Buffer.from('not an image').toString('base64'),consentRevision:revision()})).status,400);
 assert.equal((await call('alice','/tools',{kind:'document',prompt:'rewrite',consentRevision:revision(),file:'/etc/passwd'})).status,400);
});
test('document revision produces an editable Word copy and keeps source bytes unchanged',async()=>{
 const before=await call('alice',`/artifacts/${original.id}/content`).then(r=>r.arrayBuffer());
 const start=await call('alice','/tools',{kind:'document',prompt:'Make a clear short welcome document',sourceId:original.id,consentRevision:revision()});assert.equal(start.status,202);const job=await start.json();assert.equal((await call('bob','/jobs/'+job.id)).status,404);
 const j=await result('alice',job);assert.equal(j.state,'complete',j.error);edited=j.result;assert.equal(edited.kind,'document');assert.match(edited.filename,/\.docx$/);
 const output=Buffer.from(await call('alice',`/artifacts/${edited.id}/content`).then(r=>r.arrayBuffer()));assert.equal(output.subarray(0,2).toString(),'PK');
 const after=await call('alice',`/artifacts/${original.id}/content`).then(r=>r.arrayBuffer());
 assert.equal(createHash('sha256').update(Buffer.from(before)).digest('hex'),createHash('sha256').update(Buffer.from(after)).digest('hex'));
});
test('Word can be imported again and manual edits export a separate PDF',async()=>{
 const bytes=Buffer.from(await call('alice',`/artifacts/${edited.id}/content`).then(r=>r.arrayBuffer()));
 const imported=await call('alice','/files',{filename:edited.filename,data:bytes.toString('base64'),consentRevision:revision()}).then(r=>r.json());assert.match(imported.text,/Helpful, accurate copy/);
 const saved=await call('alice','/exports',{kind:'document',title:'Revised text',text:'This is a changed copy.\n\n## Details\nThe original stays intact.',format:'pdf',consentRevision:revision()});assert.equal(saved.status,201);const pdf=await saved.json();assert.notEqual(pdf.id,edited.id);
 const data=Buffer.from(await call('alice',`/artifacts/${pdf.id}/content`).then(r=>r.arrayBuffer()));assert.equal(data.subarray(0,5).toString(),'%PDF-');
});
test('website tool creates a private responsive preview and exports edits without scripts',async()=>{
 const job=await call('alice','/tools',{kind:'website',prompt:'A small local business website',consentRevision:revision()}).then(r=>r.json());const j=await result('alice',job);assert.equal(j.state,'complete',j.error);website=j.result;
 const r=await call('alice',`/artifacts/${website.id}/content`);assert.match(r.headers.get('content-security-policy')!,/sandbox/);const html=await r.text();assert.match(html,/viewport/);assert.match(html,/Test business/);assert.doesNotMatch(html,/<script/);
 const copy=await call('alice','/exports',{kind:'website',title:'Safe draft',text:'## Title\n<script>alert(1)</script>',consentRevision:revision()}).then(r=>r.json());const text=await call('alice',`/artifacts/${copy.id}/content`).then(r=>r.text());assert.match(text,/&lt;script&gt;/);assert.doesNotMatch(text,/<script/);
 assert.equal((await call('bob',`/artifacts/${website.id}/content`)).status,404);
});
test('private website downloads preserve exact bytes and prevent intermediary HTML rewriting',async()=>{
 const copy=await call('alice','/exports',{kind:'website',title:'Transport integrity',text:'# Exact draft\nContact qa16@example.test.\nUnicode: café 😀.',consentRevision:revision()}).then(r=>r.json());
 const r=await call('alice',`/artifacts/${copy.id}/content`);
 assert.equal(r.status,200);
 assert.equal(r.headers.get('cache-control'),'private, no-store, no-transform');
 assert.match(r.headers.get('content-disposition')!,/^attachment;/);
 assert.equal(r.headers.get('x-content-type-options'),'nosniff');
 assert.match(r.headers.get('content-security-policy')!,/sandbox/);
 const bytes=Buffer.from(await r.arrayBuffer());
 assert.equal(bytes.length,copy.bytes);
 assert.match(bytes.toString('utf8'),/qa16@example\.test/);
 assert.doesNotMatch(bytes.toString('utf8'),/data-cfemail|email-decode/);
 assert.equal((await call('bob',`/artifacts/${copy.id}/content`)).status,404);
});
