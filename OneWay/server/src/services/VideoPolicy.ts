// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
export const VIDEO_MAX_SECONDS=30*60;
export const VIDEO_MAX_BYTES=512*1024*1024;
export const VIDEO_CHUNK_BYTES=1024*1024;
export class VideoError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
export type VideoRead=(offset:number,length:number)=>Promise<Buffer>;

/** Bounded ISO-BMFF container inspection. No codec executable or untrusted
 * filename is run. This validates container duration, not content moderation. */
export async function inspectVideo(bytes:number,read:VideoRead):Promise<{duration:number}>{
  if(!Number.isSafeInteger(bytes)||bytes<32||bytes>VIDEO_MAX_BYTES)throw new VideoError(413,'video_size_limit');
  let position=0,boxes=0,duration:number|undefined,video=false,brand=false;
  function children(data:Buffer,start:number,end:number,depth=0){
    if(depth>4)throw new VideoError(400,'invalid_video');
    let p=start;
    while(p<end){
      if(++boxes>20000||p+8>end)throw new VideoError(400,'invalid_video');
      const size=data.readUInt32BE(p),kind=data.toString('ascii',p+4,p+8);
      if(size<8||p+size>end)throw new VideoError(400,'invalid_video');
      const body=p+8;
      if(['trak','mdia'].includes(kind))children(data,body,p+size,depth+1);
      if(kind==='mvhd'||kind==='mdhd'){
        const version=data[body],scaleOffset=version===0?12:version===1?20:-1;
        if(scaleOffset<0||body+scaleOffset+(version===0?8:12)>p+size)throw new VideoError(400,'invalid_video');
        const scale=data.readUInt32BE(body+scaleOffset),ticks=version===0?data.readUInt32BE(body+16):Number(data.readBigUInt64BE(body+24));
        const seconds=ticks/scale;
        if(!scale||!Number.isFinite(seconds)||seconds<=0||seconds>VIDEO_MAX_SECONDS+0.1)throw new VideoError(422,'video_duration_limit');
        if(kind==='mvhd')duration=seconds;
      }
      if(kind==='hdlr'&&body+12<=p+size&&data.toString('ascii',body+8,body+12)==='vide')video=true;
      p+=size;
    }
  }
  while(position<bytes){
    if(++boxes>20000)throw new VideoError(400,'invalid_video');
    const h=await read(position,Math.min(16,bytes-position));
    if(h.length<8)throw new VideoError(400,'invalid_video');
    let size=h.readUInt32BE(0),header=8;const kind=h.toString('ascii',4,8);
    if(size===1){if(h.length<16)throw new VideoError(400,'invalid_video');size=Number(h.readBigUInt64BE(8));header=16;}
    if(size===0)size=bytes-position;
    if(!Number.isSafeInteger(size)||size<header||position+size>bytes)throw new VideoError(400,'invalid_video');
    if(position===0){
      if(kind!=='ftyp'||size>4096||size<16)throw new VideoError(400,'invalid_video');
      const ftyp=await read(position+header,size-header);
      brand=['isom','iso2','mp41','mp42','avc1','qt  ','M4V '].includes(ftyp.toString('ascii',0,4));
    }
    if(kind==='moov'){
      if(size>4*1024*1024)throw new VideoError(400,'video_metadata_limit');
      const moov=await read(position+header,size-header);children(moov,0,moov.length);
    }
    position+=size;
  }
  if(!brand||!video||duration===undefined)throw new VideoError(400,'invalid_video');
  return{duration};
}
