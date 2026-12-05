// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {createHash} from 'node:crypto';
import {CborValue,encodeCanonicalCBOR,decodeCanonicalCBOR} from './DeterministicCBOR';
import {verifyDeviceSignature} from './NativeDeviceDirectory';

export const NATIVE_OLM_SUITE=1;
export type NativeEnvelope={messageId:string;conversationId:string;senderUserId:string;senderDeviceId:string;
  recipientUserId:string;recipientDeviceId:string;contentType:number;createdAt:number;replayId:string;
  messageType:number;senderRevision:number;recipientRevision:number;claimMessageId:string;
  attachmentLocators:string[];wire:Buffer;wireDigest:Buffer;signature:Buffer;signingBytes:Buffer;ciphertext:Buffer};
const hash=(b:Buffer)=>createHash('sha256').update(b).digest();
function invalid():never{throw new Error('invalid_native_envelope');}
function bytes(v:CborValue|undefined,n:number):Buffer{if(!Buffer.isBuffer(v)||v.length!==n)return invalid();return v;}
function number(v:CborValue|undefined,min:number,max:number):number{if(typeof v!=='number'||v<min||v>max)return invalid();return v;}
function user(v:CborValue|undefined):string{if(typeof v!=='string'||!v.length||Buffer.byteLength(v)>128)return invalid();return v;}
function map(v:CborValue|undefined,keys:number[]):Map<number,CborValue>{if(!(v instanceof Map)||v.size!==keys.length||keys.some(k=>!v.has(k)))return invalid();return v;}
export function nativeUUID(data:Buffer):string {
  if(data.length!==16)return invalid();const h=data.toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
export function nativeEnvelopeSigningBytes(header:Map<number,CborValue>):Buffer {
  map(header,Array.from({length:14},(_,i)=>i+1));
  return Buffer.concat([Buffer.from('OneWay.NativeEnvelope.Signature.1\0','utf8'),encodeCanonicalCBOR(header)]);
}
export function nativeAAD(header:Map<number,CborValue>):Buffer {
  const aad=new Map<number,CborValue>();for(let k=1;k<=10;k++)aad.set(k,header.get(k)!);
  const metadata=header.get(11);if(!Buffer.isBuffer(metadata))return invalid();
  const locators=header.get(13);if(!Array.isArray(locators))return invalid();
  aad.set(11,hash(metadata));aad.set(12,hash(encodeCanonicalCBOR(locators)));
  return encodeCanonicalCBOR(aad);
}
/** Parse only routing/authentication metadata. Never decrypt or decode private content. */
export function parseNativeEnvelope(wire:Buffer):NativeEnvelope {
  if(wire.length>128*1024)return invalid();
  const header=map(decodeCanonicalCBOR(wire),Array.from({length:15},(_,i)=>i+1));
  if(header.get(1)!==1||header.get(2)!==NATIVE_OLM_SUITE)return invalid();
  const messageId=nativeUUID(bytes(header.get(3),16)),conversationId=nativeUUID(bytes(header.get(4),16));
  const senderUserId=user(header.get(5)),senderDeviceId=nativeUUID(bytes(header.get(6),16));
  const recipient=map(header.get(7),[1,2,3]);if(recipient.get(1)!==1)return invalid();
  const recipientUserId=user(recipient.get(2)),recipientDeviceId=nativeUUID(bytes(recipient.get(3),16));
  const contentType=number(header.get(8),1,6),createdAt=number(header.get(9),0,Number.MAX_SAFE_INTEGER),replayId=nativeUUID(bytes(header.get(10),16));
  const rawMetadata=header.get(11);if(!Buffer.isBuffer(rawMetadata)||rawMetadata.length>256)return invalid();
  const metadata=map(decodeCanonicalCBOR(rawMetadata),[1,2,3,4]);
  const messageType=number(metadata.get(1),0,1),senderRevision=number(metadata.get(2),1,2147483647),recipientRevision=number(metadata.get(3),1,2147483647);
  const claimMessageId=nativeUUID(bytes(metadata.get(4),16));
  if((messageType===1)!==(claimMessageId==='00000000-0000-0000-0000-000000000000'))return invalid();
  const ciphertext=header.get(12);if(!Buffer.isBuffer(ciphertext)||ciphertext.length<32||ciphertext.length>65536)return invalid();
  const locators=header.get(13);if(!Array.isArray(locators)||locators.length!==(contentType===2?1:0))return invalid();
  let previous:Buffer|undefined;
  for(const locator of locators){const b=bytes(locator,16);if(previous&&Buffer.compare(previous,b)>=0)return invalid();previous=b;}
  const digest=bytes(header.get(14),32);if(!hash(nativeAAD(header)).equals(digest))return invalid();
  const signature=bytes(header.get(15),64);header.delete(15);
  return{messageId,conversationId,senderUserId,senderDeviceId,recipientUserId,recipientDeviceId,contentType,createdAt,replayId,
    messageType,senderRevision,recipientRevision,claimMessageId,attachmentLocators:locators.map(item=>nativeUUID(item as Buffer)),wire:Buffer.from(wire),wireDigest:hash(wire),signature,signingBytes:nativeEnvelopeSigningBytes(header),ciphertext};
}
export function authenticateNativeEnvelope(envelope:NativeEnvelope,deviceSigningKey:Buffer):boolean {
  return verifyDeviceSignature(deviceSigningKey,envelope.signingBytes,envelope.signature);
}
