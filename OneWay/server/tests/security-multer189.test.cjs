'use strict';
// Harmless in-memory multipart requests only. Auth/DB/storage dependencies are
// explicit fixtures; this is parser/route compatibility, not account admission.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const ts = require('typescript');
const multerPath = process.env.ONEWAY_TEST_MULTER_DIRECTORY || path.dirname(require.resolve('multer/package.json'));
const multer = require(multerPath);
assert.equal(require(path.join(multerPath, 'package.json')).version, '2.5.0');
function compiled(relative, replacements = {}) {
  const file = path.join(__dirname, '..', relative);
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true
  }}).outputText;
  const value = new Module(file, module); value.filename = file;
  value.paths = module.paths;
  value.require = name => Object.hasOwn(replacements, name) ? replacements[name] : require(name);
  value._compile(output, file); return value.exports;
}
const {boundedMultipartLimits} = compiled('src/lib/multipartLimits.ts');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=', 'base64');
function multipart(files = [], fields = []) {
  const boundary = 'OneWay189OrdinaryFixture'; const chunks = [];
  for (const [name, value] of fields) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  for (const item of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${item.field || 'image'}"; filename="fixture.png"\r\nContent-Type: ${item.type || 'image/png'}\r\n\r\n`), item.data || pixel, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {body: Buffer.concat(chunks), boundary};
}
function request(fixture, run, {authorized = true, abort = false} = {}) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough(); req.method = 'POST'; req.url = '/image'; req.originalUrl = '/api/uploads/image';
    req.headers = {'content-type': 'multipart/form-data; boundary=' + fixture.boundary, 'content-length': String(fixture.body.length), ...(authorized ? {authorization:'Bearer FICTIONAL_TEST_ONLY'} : {})};
    req.query = {}; req.protocol = 'https'; req.get = name => name.toLowerCase() === 'host' ? 'fixture.invalid' : req.headers[name.toLowerCase()];
    // A normal HTTP server owns the request error. This does not intercept errors
    // on Multer's internal parser/file streams.
    req.on('error', () => {});
    const res = new EventEmitter(); res.statusCode = 200; res.headersSent = false;
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('fixture request timed out')); } }, 2000);
    const finish = body => { if (settled) return; settled = true; clearTimeout(timer); res.headersSent = true; res.emit('finish'); resolve({status:res.statusCode, body, req}); };
    res.status = status => {res.statusCode = status; return res;}; res.json = finish;
    run(req, res, error => {res.statusCode = error ? 500 : 404;finish({error: error ? 'fixture_error_handler' : 'fixture_not_found'});});
    if (abort) { req.write(fixture.body.subarray(0, Math.min(fixture.body.length, 160))); req.destroy(new Error('ordinary fixture cancellation')); }
    else req.end(fixture.body);
  });
}
function route({storageFailure = false} = {}) {
  const writes = [], audits = [], errors = [];
  const fakeFS = {mkdir:async()=>{},writeFile:async(name, bytes)=>{if(storageFailure)throw new Error('fixture storage unavailable');writes.push(Buffer.from(bytes));}};
  const auth = (req,res,next) => req.headers.authorization === 'Bearer FICTIONAL_TEST_ONLY' ? next() : res.status(401).json({error:'unauthorized'});
  const {uploadsRouter} = compiled('src/routes/uploads.ts', {
    multer, '../lib/multipartLimits':{boundedMultipartLimits}, 'node:fs/promises':fakeFS,
    '../lib/db':{prisma:{}}, '../middleware/auth':{authMiddleware:auth},
    '../lib/storage/S3ObjectStorage':{S3ObjectStorage:{fromEnv:()=>null}},
    '../lib/logger':{logger:{error:()=>errors.push(true)}},
    '../services/audit/AuditEventService':{recordAuditEventSafe:async(...args)=>audits.push(args)}
  });
  const router=uploadsRouter();return {run:router.handle.bind(router),writes,audits,errors};
}

test('valid single image preserves response and exact bytes', async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}]),handler.run);
  assert.equal(response.status,201);assert.match(response.body.url,/^https:\/\/fixture\.invalid\/uploads\/storefronts\//);
  assert.equal(handler.writes.length,1);assert.deepEqual(handler.writes[0],pixel);
});
test('authentication happens before multipart parsing',async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}]),handler.run,{authorized:false});
  assert.equal(response.status,401);assert.equal(handler.writes.length,0);assert.equal(response.req.file,undefined);
});
test('ordinary MIME rejection preserves400 error contract',async()=>{
  const handler=route();const response=await request(multipart([{type:'text/plain',data:Buffer.from('fixture')}]),handler.run);
  assert.equal(response.status,400);assert.equal(handler.writes.length,0);
});
test('signature mismatch is rejected after parser without storage write',async()=>{
  const handler=route();const response=await request(multipart([{type:'image/png',data:Buffer.from('ordinary wrong signature')}]),handler.run);
  assert.equal(response.status,400);assert.equal(response.body.field,'image');assert.equal(handler.writes.length,0);
});
test('file above actual10MiB route limit preserves413',async()=>{
  const handler=route();const data=Buffer.alloc(10*1024*1024+1);pixel.copy(data);
  const response=await request(multipart([{data}]),handler.run);
  assert.equal(response.status,413);assert.equal(handler.writes.length,0);
});
test('missing and unexpected file fields return400',async()=>{
  const handler=route();assert.equal((await request(multipart([], [['caption','ordinary metadata']]),handler.run)).status,400);
  assert.equal((await request(multipart([{field:'other'}]),handler.run)).status,400);assert.equal(handler.writes.length,0);
});
test('ordinary flat text metadata remains accepted with image',async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}], [['caption','ordinary metadata']]),handler.run);
  assert.equal(response.status,201);assert.equal(response.req.body.caption,'ordinary metadata');
});
test('harmless low numeric bracket index is bounded; next valid request survives',async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}], [['caption[1]','ordinary value']]),handler.run);
  assert.equal(response.status,400);assert.equal((await request(multipart([{data:pixel}]),handler.run)).status,201);
});
test('harmless one-level object metadata is bounded; flat metadata still works',async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}], [['caption[text]','ordinary value']]),handler.run);
  assert.equal(response.status,400);assert.equal(handler.writes.length,0);
  assert.equal((await request(multipart([{data:pixel}], [['caption','ordinary value']]),handler.run)).status,201);
});
test('storage error reaches existing500 response path',async()=>{
  const handler=route({storageFailure:true});const response=await request(multipart([{data:pixel}]),handler.run);
  assert.equal(response.status,500);assert.equal(handler.errors.length,1);
});
test('ordinary canceled stream reports failure without uncaught parser error; following request works',async()=>{
  const handler=route();const response=await request(multipart([{data:pixel}]),handler.run,{abort:true});
  assert.equal(response.status,500);assert.equal(handler.writes.length,0);
  assert.equal((await request(multipart([{data:pixel}]),handler.run)).status,201);
});
test('mailgun-equivalent ten-file and hundred-flat-field boundary preserves declared allowance',async()=>{
  const limits=boundedMultipartLimits({files:10,fileSize:25_000_000,fields:100});
  assert.equal(limits.files,10);assert.equal(limits.fields,100);assert.equal(limits.parts,111);
  const middleware=multer({storage:multer.memoryStorage(),limits}).any();
  const files=Array.from({length:10},(_,i)=>({field:'attachment-'+(i+1)}));
  const fields=[['timestamp','1800000000'],['token','fictional'],['signature','fictional'],...Array.from({length:97},(_,i)=>['metadata-'+i,'ordinary value'])];
  const response=await request(multipart(files, fields),
    (req,res,next)=>middleware(req,res,error=>error?next(error):res.json({count:req.files.length,fields:req.body})));
  assert.equal(response.status,200);assert.equal(response.body.count,10);assert.equal(Object.keys(response.body.fields).length,100);assert.equal(response.body.fields.timestamp,'1800000000');
});
test('existing tighter consumer limits are preserved',()=>{
  const selected=boundedMultipartLimits({files:1,fields:1,fieldSize:80,parts:3,fileSize:1024});
  assert.deepEqual(selected,{fieldNameSize:100,fieldSize:80,headerPairs:2000,files:1,fields:1,parts:3,fileSize:1024,fieldArrayIndexLimit:0,fieldNestingDepth:0});
});

test('limits normalize undefined values and reject null/nonfinite bounds',()=>{
  const value=boundedMultipartLimits({fileSize:1024,files:undefined,fields:undefined,parts:undefined});
  assert.equal(value.files,1);assert.equal(value.fields,100);assert.equal(value.parts,102);
  assert.throws(()=>boundedMultipartLimits(null),TypeError);
  for(const key of ['fileSize','files','fields','fieldSize','fieldNameSize','parts','headerPairs','fieldArrayIndexLimit','fieldNestingDepth']) {
    for(const bad of [null,Infinity,NaN,-1,1.5]) assert.throws(()=>boundedMultipartLimits({fileSize:1024,[key]:bad}),RangeError);
  }
});
