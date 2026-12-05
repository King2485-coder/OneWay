import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {parsePatch,requirePatch} from '../src/lib/parsePatch';
import {quoteInput} from '../src/services/commerce/Commerce';

test('PATCH preserves omitted approval, publication, pricing and inventory settings',()=>{
  const schema=z.object({name:z.string(),approvalRequired:z.boolean().default(true),published:z.boolean().default(false),price:z.number().default(0),inventory:z.number().default(0)}).partial();
  const result=parsePatch(schema,{name:'New name'});
  assert.equal(result.success,true);if(result.success)assert.deepEqual(result.data,{name:'New name'});
  assert.deepEqual(requirePatch(schema,{approvalRequired:false,inventory:0}),{approvalRequired:false,inventory:0});
  assert.equal(parsePatch(schema,{price:'invalid'}).success,false);
  assert.deepEqual(requirePatch(schema,{}),{});
  assert.deepEqual(requirePatch(schema,Object.assign(Object.create({published:true}),{name:'Own fields only'})),{name:'Own fields only'});
});
test('commerce still applies nested creation defaults without enabling payment automation',()=>{
  const parsed=quoteInput.parse({items:[{productId:randomUUID(),quantity:1}]});
  assert.deepEqual(parsed.items[0].options,{});
  assert.equal(parsed.preferences.fulfillmentType,'PICKUP');
  assert.equal(parsed.preferences.paymentPreference,'secure_checkout');
  assert.equal(parsed.preferences.tipMinor,0);
});
test('oversized constrained arrays reject before per-item validation allocations',()=>{
  let visited=0;
  const schema=z.array(z.string().superRefine(()=>{visited++;})).max(2);
  const result=schema.safeParse(Array(10000).fill('untrusted'));
  assert.equal(result.success,false);assert.equal(visited,0);
  if(!result.success)assert.equal(result.error.issues.length,1);
});

const require=createRequire(import.meta.url);
const apnRequire=createRequire(require.resolve('apn/lib/credentials/index.js'));
test('actual APNs token preparation works with patched JWT and verifies ES256 without a network request',()=>{
  assert.match(apnRequire('jsonwebtoken/package.json').version,/^9\./);
  const jwt=apnRequire('jsonwebtoken');
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const credentials=apnRequire('./index.js')({logger:()=>undefined});
  const token=credentials.token({key:keys.privateKey.export({format:'pem',type:'pkcs8'}),keyId:'TESTKEY001',teamId:'TESTTEAM01'});
  const decoded=jwt.verify(token.current,keys.publicKey,{algorithms:['ES256'],issuer:'TESTTEAM01',complete:true});
  assert.equal(decoded.header.kid,'TESTKEY001');assert.equal(decoded.header.alg,'ES256');
  assert.equal(token.isExpired(3600),false);token.regenerate(0);
  assert.equal(token.generation,1);assert.ok(jwt.verify(token.current,keys.publicKey,{algorithms:['ES256'],issuer:'TESTTEAM01'}));
  assert.throws(()=>jwt.verify(token.current,keys.publicKey,{algorithms:['HS256']}));
});
test('actual APNs certificate and PKCS12 parsing preserve credential behavior with patched forge',()=>{
  const forge=apnRequire('node-forge');assert.equal(apnRequire('node-forge/package.json').version,'1.4.4');
  const pair=generateKeyPairSync('rsa',{modulusLength:2048});
  const keyPem=pair.privateKey.export({type:'pkcs1',format:'pem'}).toString();
  const privateKey=forge.pki.privateKeyFromPem(keyPem);
  const cert=forge.pki.createCertificate();cert.publicKey=forge.pki.publicKeyFromPem(pair.publicKey.export({type:'spki',format:'pem'}).toString());
  cert.serialNumber='01';cert.validity.notBefore=new Date(Date.now()-60000);cert.validity.notAfter=new Date(Date.now()+86400000);
  cert.setSubject([{name:'commonName',value:'Synthetic APNs compatibility test'}]);cert.setIssuer(cert.subject.attributes);
  cert.sign(privateKey,forge.md.sha256.create());
  const parseCert=apnRequire('./certificate/parsePemCertificate'),parseKey=apnRequire('./certificate/parsePemKey'),parseP12=apnRequire('./certificate/parsePkcs12');
  const parsed=parseCert(forge.pki.certificateToPem(cert));assert.equal(parsed.length,1);
  assert.equal(parsed[0].key().fingerprint(),parseKey(keyPem).fingerprint());
  const p12=forge.pkcs12.toPkcs12Asn1(privateKey,[cert],'synthetic-only',{algorithm:'3des'});
  const bytes=Buffer.from(forge.asn1.toDer(p12).getBytes(),'binary');
  const decoded=parseP12(bytes,'synthetic-only');assert.equal(decoded.key.fingerprint(),parsed[0].key().fingerprint());
  assert.equal(decoded.certificates.length,1);assert.throws(()=>parseP12(bytes,'wrong-passphrase'));
});
