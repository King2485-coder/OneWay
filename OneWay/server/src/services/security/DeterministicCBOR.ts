// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Deliberately narrow RFC 8949 subset for the versioned native-message contract.
// No floats, tags, indefinite lengths, duplicate keys, booleans or null values.
export type CborValue=number|string|Buffer|CborValue[]|Map<number,CborValue>;
const LIMIT=4*1024*1024,MAX_NODES=4096;
function invalid():never {throw new Error('invalid_canonical_cbor');}
function header(major:number,n:number):Buffer {
  if(!Number.isSafeInteger(n)||n<0)invalid();
  if(n<24)return Buffer.from([major*32+n]);
  if(n<=0xff)return Buffer.from([major*32+24,n]);
  if(n<=0xffff){const b=Buffer.alloc(3);b[0]=major*32+25;b.writeUInt16BE(n,1);return b;}
  if(n<=0xffffffff){const b=Buffer.alloc(5);b[0]=major*32+26;b.writeUInt32BE(n,1);return b;}
  const b=Buffer.alloc(9);b[0]=major*32+27;b.writeBigUInt64BE(BigInt(n),1);return b;
}
export function encodeCanonicalCBOR(value:CborValue):Buffer {
  let nodes=0;
  const encode=(v:CborValue,depth:number):Buffer=>{
    if(depth>8||++nodes>MAX_NODES)invalid();
    let result:Buffer;
    if(typeof v==='number')result=header(0,v);
    else if(typeof v==='string'){
      const bytes=Buffer.from(v,'utf8');
      if(bytes.length>4096||new TextDecoder('utf-8',{fatal:true}).decode(bytes)!==v)invalid();
      result=Buffer.concat([header(3,bytes.length),bytes]);
    } else if(Buffer.isBuffer(v)){
      if(v.length>LIMIT)invalid();result=Buffer.concat([header(2,v.length),v]);
    } else if(Array.isArray(v)){
      if(v.length>1024)invalid();result=Buffer.concat([header(4,v.length),...v.map(item=>encode(item,depth+1))]);
    } else if(v instanceof Map){
      if(v.size>64)invalid();
      const keys=[...v.keys()].sort((a,b)=>a-b);
      result=Buffer.concat([header(5,keys.length),...keys.flatMap(key=>[header(0,key),encode(v.get(key)!,depth+1)])]);
    } else invalid();
    if(result.length>LIMIT)invalid();return result;
  };
  return encode(value,0);
}
export function decodeCanonicalCBOR(input:Buffer):CborValue {
  if(input.length===0||input.length>LIMIT)invalid();
  let offset=0,nodes=0;
  const take=(n:number):Buffer=>{if(n<0||n>input.length-offset)invalid();const b=input.subarray(offset,offset+n);offset+=n;return b;};
  const decode=(depth:number):CborValue=>{
    if(depth>8||++nodes>MAX_NODES)invalid();
    const first=take(1)[0],major=first>>5,additional=first&31;
    let count:number;
    if(additional<24)count=additional;
    else if(additional===24){count=take(1)[0];if(count<24)invalid();}
    else if(additional===25){count=take(2).readUInt16BE();if(count<=0xff)invalid();}
    else if(additional===26){count=take(4).readUInt32BE();if(count<=0xffff)invalid();}
    else if(additional===27){const n=take(8).readBigUInt64BE();if(n<=0xffffffffn||n>BigInt(Number.MAX_SAFE_INTEGER))invalid();count=Number(n);}
    else invalid();
    if(major===0)return count;
    if(major===2)return Buffer.from(take(count));
    if(major===3){if(count>4096)invalid();try{return new TextDecoder('utf-8',{fatal:true}).decode(take(count));}catch{invalid();}}
    if(major===4){if(count>1024)invalid();return Array.from({length:count},()=>decode(depth+1));}
    if(major===5){
      if(count>64)invalid();const map=new Map<number,CborValue>();let last=-1;
      for(let i=0;i<count;i++){
        const key=decode(depth+1);if(typeof key!=='number'||key<=last)invalid();
        last=key;map.set(key,decode(depth+1));
      }
      return map;
    }
    return invalid();
  };
  const result=decode(0);if(offset!==input.length)invalid();return result;
}
