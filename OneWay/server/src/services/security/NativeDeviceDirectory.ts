// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHash,createPublicKey,verify} from 'node:crypto';
import {CborValue,decodeCanonicalCBOR} from './DeterministicCBOR';

export type NativeDevice={id:Buffer;curveKey:Buffer;signingKey:Buffer;revoked:boolean};
export type NativeDirectory={owner:string;rootKey:Buffer;revision:number;previousDigest:Buffer;devices:NativeDevice[];payload:Buffer;signature:Buffer;digest:Buffer};
const ED25519_SPKI=Buffer.from('302a300506032b6570032100','hex');
export function nativeDirectorySigningBytes(payload:Buffer):Buffer {
  return Buffer.concat([Buffer.from('OneWay.NativeDirectory.Signature.1\0','utf8'),payload]);
}
function invalid():never{throw new Error('invalid_signed_device_directory');}
export function verifyDeviceSignature(key:Buffer,payload:Buffer,signature:Buffer):boolean {
  if(key.length!==32||signature.length!==64||payload.length>1024*1024)return false;
  try{return verify(null,payload,createPublicKey({key:Buffer.concat([ED25519_SPKI,key]),type:'spki',format:'der'}),signature);}catch{return false;}
}
function map(v:CborValue|undefined,keys:number[]):Map<number,CborValue>{
  if(!(v instanceof Map)||v.size!==keys.length||keys.some(k=>!v.has(k)))return invalid();return v;
}
function bytes(v:CborValue|undefined,length:number):Buffer {if(!Buffer.isBuffer(v)||v.length!==length)return invalid();return v;}
function integer(v:CborValue|undefined,min:number,max:number):number {if(typeof v!=='number'||v<min||v>max)return invalid();return v;}

/** Account-root signature covers the entire sorted device list, not server assertions. */
export function parseNativeDirectory(payload:Buffer,signature:Buffer):NativeDirectory {
  if(payload.length>65536)return invalid();
  const directory=map(decodeCanonicalCBOR(payload),[1,2,3,4,5,6]);
  if(directory.get(1)!==1)return invalid();
  const owner=directory.get(2);
  if(typeof owner!=='string'||!owner.length||Buffer.byteLength(owner)>128)return invalid();
  const rootKey=bytes(directory.get(3),32),revision=integer(directory.get(4),1,2147483647),previousDigest=bytes(directory.get(5),32);
  if(!verifyDeviceSignature(rootKey,nativeDirectorySigningBytes(payload),signature))return invalid();
  const list=directory.get(6);if(!Array.isArray(list)||!list.length||list.length>32)return invalid();
  const curves=new Set<string>(),signing=new Set<string>();let last:Buffer|undefined;
  const devices=list.map(value=>{
    const item=map(value,[1,2,3,4]);
    const id=bytes(item.get(1),16),curveKey=bytes(item.get(2),32),signingKey=bytes(item.get(3),32),state=integer(item.get(4),0,1);
    if(last&&Buffer.compare(last,id)>=0)return invalid();last=id;
    if(curves.has(curveKey.toString('hex'))||signing.has(signingKey.toString('hex')))return invalid();
    curves.add(curveKey.toString('hex'));signing.add(signingKey.toString('hex'));
    return{id,curveKey,signingKey,revoked:state===1};
  });
  return{owner,rootKey,revision,previousDigest,devices,payload:Buffer.from(payload),signature:Buffer.from(signature),digest:createHash('sha256').update(payload).digest()};
}

/** Root replacement, list rollback, silent omission and revoked-key reuse fail closed. */
export function validateDirectoryTransition(previous:NativeDirectory|null,next:NativeDirectory):void {
  if(!previous){
    if(next.revision!==1||!next.previousDigest.equals(Buffer.alloc(32))||!next.devices.some(d=>!d.revoked))invalid();return;
  }
  if(next.owner!==previous.owner||!next.rootKey.equals(previous.rootKey)||next.revision!==previous.revision+1||!next.previousDigest.equals(previous.digest))invalid();
  const byID=new Map(next.devices.map(device=>[device.id.toString('hex'),device]));
  for(const old of previous.devices){
    const current=byID.get(old.id.toString('hex'));
    if(!current||!old.curveKey.equals(current.curveKey)||!old.signingKey.equals(current.signingKey)||(old.revoked&&!current.revoked))invalid();
  }
}
