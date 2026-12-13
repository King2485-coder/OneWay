import {test,before,after} from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import express from 'express';
import {imageIntent,resolveImageRequest} from '../src/services/quantumAIImageIntent';
import {quantumAIRouter} from '../src/routes/quantumAI';
import {quantumAIConfiguration} from '../src/services/quantumAI';

test('direct image requests select generation, including polite natural language',()=>{
 for(const prompt of ['Generate an image of a purple cup','Please make me a picture of a dog','Could you please create a futuristic logo for a shop?','Draw a cat in a garden','I want an image of a beach','I’d like a beautiful photo of a forest'])assert.equal(imageIntent(prompt).action,'create',prompt);
});
test('questions, negations and requests to write prompts stay in text chat',()=>{
 for(const prompt of ['Explain how to generate an image','Do not generate an image','Please don’t generate a picture','Write a prompt for a coffee cup image','Generate an image generation prompt for a cat','Make a detailed prompt for an image','Create a website with an image','"Generate an image of a dog"','Draw conclusions from this document'])assert.equal(imageIntent(prompt).action,'chat',prompt);
});
test('image edits use the current image, while new image requests do not reuse it',()=>{
 for(const prompt of ['Make it blue','Make this image brighter','Change the background to white','Crop this photo','Add sunglasses to it'])assert.equal(imageIntent(prompt,true).action,'edit',prompt);
 assert.equal(imageIntent('Generate an image of a dog',true).action,'create');
 assert.equal(imageIntent('Make it blue',false).action,'chat');
 for(const prompt of ['Change my password','Change the website colors','Add it to my cart','Explain why it is blue'])assert.equal(imageIntent(prompt,true).action,'chat',prompt);
});
test('capability questions request a scene instead of making an arbitrary image',()=>{
 assert.deepEqual(imageIntent('Can you generate images?'),{action:'create',needsDescription:true});
});
let directory:string,server:any,base:string,calls:any[]=[];
before(async()=>{
 directory=await mkdtemp(path.join(os.tmpdir(),'oneway-image-route-test-'));await mkdir(path.join(directory,'bin'));
 for(const name of ['mflux-generate-flux2','mflux-generate-flux2-edit'])await writeFile(path.join(directory,'bin',name),'');
 const manifest=JSON.stringify({files:[{path:'test-fixture.safetensors',sha256:'b'.repeat(64)}]});
 await writeFile(path.join(directory,'oneway-artifact-manifest.json'),manifest);
 await writeFile(path.join(directory,'oneway-model-license.json'),JSON.stringify({model:'black-forest-labs/FLUX.2-klein-4B',license:'Apache-2.0',source:'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B',artifactManifestSHA256:createHash('sha256').update(manifest).digest('hex'),reviewedBy:'test fixture only'}));
 process.env.ONEWAY_AI_ENABLED='true';process.env.ONEWAY_AI_DOCUMENT_PYTHON=process.execPath;process.env.ONEWAY_AI_IMAGE_BIN=path.join(directory,'bin');process.env.ONEWAY_AI_IMAGE_MODEL_PATH=directory;
 const app=express();app.use(express.json());app.use('/ai',quantumAIRouter((req,res,next)=>{if(!req.header('x-test-user')){res.status(401).end();return;}(req as any).userId=req.header('x-test-user');next();},async(user,input)=>{calls.push({user,input});return{id:'11111111-1111-4111-8111-111111111111',state:'working'};}));
 server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}/ai`;
});
after(async()=>{await new Promise<void>(r=>server.close(r));await rm(directory,{recursive:true,force:true});});
async function call(prompt:string,revision=quantumAIConfiguration().revision!,imageSourceId?:string,user='alice'){
 return fetch(base+'/chat',{method:'POST',headers:{'Content-Type':'application/json',...(user?{'x-test-user':user}:{})},body:JSON.stringify({messages:[{role:'user',content:prompt}],consentRevision:revision,...(imageSourceId?{imageSourceId}:{})})});
}
test('chat image dispatch requires authentication and consent and returns a trackable job',async()=>{
 assert.equal((await call('Generate an image of a cat',undefined,undefined,'')).status,401);
 assert.equal((await call('Generate an image of a cat','0'.repeat(64))).status,409);assert.equal(calls.length,0);
 const response=await call('Generate an image of a purple cup');assert.equal(response.status,200);const body=await response.json();assert.equal(body.tool,'image');assert.ok(body.toolJob.id);assert.equal(calls[0].user,'alice');assert.equal(calls[0].input.kind,'image');assert.equal(calls[0].input.sourceId,undefined);
});
test('follow-up edits pass an image reference; a new image never accidentally edits the old one',async()=>{
 const id='22222222-2222-4222-8222-222222222222';await call('Make it blue',undefined,id);assert.equal(calls.at(-1).input.sourceId,id);
 await call('Create an image of a dog',undefined,id);assert.equal(calls.at(-1).input.sourceId,undefined);
 const count=calls.length,body=await call('Can you generate images?').then(r=>r.json());assert.equal(body.suggestedTool,'image');assert.equal(calls.length,count);assert.match(body.text,/describe/i);
});

test('bare generate retries reuse the user’s earlier scene, never an assistant suggestion',()=>{
 const scene='Create an animated image of cats playing in a field';
 const result=resolveImageRequest([{role:'user',content:scene},{role:'assistant',content:'I cannot generate images'},{role:'user',content:'Generate image please'}]);
 assert.equal(result.intent.action,'create');assert.equal(result.prompt,scene);
 const question=resolveImageRequest([{role:'user',content:scene},{role:'assistant',content:'Done'},{role:'user',content:'Can you generate images?'}]);
 assert.deepEqual(question.intent,{action:'create',needsDescription:true});
 const quoted=resolveImageRequest([{role:'assistant',content:scene},{role:'user',content:'Generate image please'}]);
 assert.equal(quoted.prompt,'Generate image please');assert.deepEqual(quoted.intent,{action:'create',needsDescription:true});
 assert.deepEqual(imageIntent('Help me create an image please?'),{action:'create',needsDescription:true});
});
