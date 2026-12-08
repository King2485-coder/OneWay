// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHash,createPublicKey,verify} from 'node:crypto';
import {constants,closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {z} from 'zod';

const hash=z.string().regex(/^[a-f0-9]{64}$/),commit=z.string().regex(/^[a-f0-9]{40}$/);
const release=z.object({version:z.literal(1),purpose:z.literal('oneway-native-production-release'),
  audience:z.literal('urn:oneway:native:production:v1'),serverCommit:commit,iosExecutableSHA256:hash,iosPackageSHA256:hash,
  issuedAt:z.number().int().safe().nonnegative(),scope:z.literal('all-compatible-direct-accounts'),
  security:z.object({approved:z.literal(true),reportSHA256:hash,openCritical:z.literal(0),openHigh:z.literal(0),openMedium:z.literal(0)}).strict(),
  export:z.object({approved:z.literal(true),reportSHA256:hash}).strict(),
  binaryLicensing:z.object({permissiveOnly:z.literal(true),reportSHA256:hash}).strict()
}).strict();
const envelope=z.object({version:z.literal(1),payload:z.string().min(1).max(24000),signature:z.string().length(88)}).strict();
export type NativeProductionAdmission=z.infer<typeof release>;
export const NATIVE_RELEASE_SIGNATURE_DOMAIN=Buffer.from('OneWay Native Production Release v1\0','utf8');
const files=['approval.json','security-review.pdf','export-determination.pdf','binary-provenance.json'] as const;
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const canonicalBase64=(text:string,max:number)=>{if(!/^[A-Za-z0-9+/]+={0,2}$/.test(text))throw Error('encoding');const b=Buffer.from(text,'base64');if(b.length>max||b.toString('base64')!==text)throw Error('encoding');return b;};
let cached:{key:string;value:NativeProductionAdmission}|undefined;
function protectedStat(path:string,directory=false){
  const s=lstatSync(path,{bigint:true});
  if(s.isSymbolicLink()||(directory?!s.isDirectory():!s.isFile())||Number(s.mode)&0o077||
    !process.getuid||Number(s.uid)!==process.getuid())throw Error('unsafe release evidence');
  return s;
}
function protectedRead(path:string,max:number){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const s=fstatSync(fd);if(!s.isFile()||s.size<=0||s.size>max||s.mode&0o077||s.uid!==process.getuid?.())throw Error('unsafe release evidence');
    const b=Buffer.alloc(s.size+1);let count=0;while(count<b.length){const n=readSync(fd,b,count,b.length-count,null);if(!n)break;count+=n;}if(count!==s.size)throw Error('changed evidence');return b.subarray(0,count);
  }finally{closeSync(fd);}
}
/** An explicit release authority must verify genuine outside review/export/rights
 * records, then sign their hashes and the exact server/app baseline. This process
 * never creates a production key, attestation or approval. Missing evidence denies.
 * Removing the key/bundle or deploying a different commit revokes admission.
 * Approvals do not time-expire and interrupt established users unexpectedly.
 */
export function nativeProductionAdmission(env:NodeJS.ProcessEnv=process.env,now=Date.now()):NativeProductionAdmission|null{
  if(!Number.isSafeInteger(now)||now<0){cached=undefined;return null;}
  if(env.NODE_ENV!=='production'||env.ONEWAY_NATIVE_E2EE_REHEARSAL==='true'||
    env.ONEWAY_NATIVE_E2EE_AUDIENCE!=='urn:oneway:native:production:v1'||!env.DATABASE_URL?.startsWith('file:')||
    !env.ONEWAY_NATIVE_RELEASE_BUNDLE||!env.ONEWAY_NATIVE_RELEASE_PUBLIC_KEY||!env.RENDER_GIT_COMMIT){cached=undefined;return null;}
  try{
    const directory=env.ONEWAY_NATIVE_RELEASE_BUNDLE;
    if(!isAbsolute(directory)||realpathSync(directory)!==resolve(directory))throw Error('unsafe directory');
    const stats=[protectedStat(directory,true),...files.map(f=>protectedStat(join(directory,f)))];
    const stamp=stats.map(s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')).join('|');
    const key=sha([directory,env.ONEWAY_NATIVE_RELEASE_PUBLIC_KEY,env.RENDER_GIT_COMMIT,stamp].join('\0'));
    if(cached?.key===key){if(cached.value.issuedAt>now)return null;return cached.value;}
    const e=envelope.parse(JSON.parse(protectedRead(join(directory,files[0]),32768).toString('utf8')));
    const payload=canonicalBase64(e.payload,16000),signature=canonicalBase64(e.signature,64);
    const publicKey=createPublicKey(env.ONEWAY_NATIVE_RELEASE_PUBLIC_KEY);
    if(publicKey.asymmetricKeyType!=='ed25519'||signature.length!==64||
      !verify(null,Buffer.concat([NATIVE_RELEASE_SIGNATURE_DOMAIN,payload]),publicKey,signature))throw Error('approval signature');
    const v=release.parse(JSON.parse(payload.toString('utf8')));
    if(v.serverCommit!==env.RENDER_GIT_COMMIT||v.issuedAt>now)throw Error('wrong release');
    const expected=[v.security.reportSHA256,v.export.reportSHA256,v.binaryLicensing.reportSHA256];
    for(let i=0;i<3;i++)if(sha(protectedRead(join(directory,files[i+1]),8*1024*1024))!==expected[i])throw Error('evidence changed');
    // Recheck after reads before caching the exact private evidence snapshot.
    const after=[protectedStat(directory,true),...files.map(f=>protectedStat(join(directory,f)))];
    if(after.map(s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')).join('|')!==stamp)throw Error('evidence changed');
    const frozen=Object.freeze({...v,security:Object.freeze(v.security),export:Object.freeze(v.export),binaryLicensing:Object.freeze(v.binaryLicensing)});
    cached={key,value:frozen};return frozen;
  }catch{cached=undefined;return null;}
}
