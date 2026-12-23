import fs from'node:fs';import path from'node:path';import{randomUUID}from'node:crypto';
import{validateOperatorConfiguration}from'../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';
import{UUID,integer}from'./admitted-context.mjs';
/** CAS for room metadata only. All operator writers must share this lock.
 * Never creates user mappings, trust, release flags or an approval. */
export function createProtectedRoomMappingCommitter({operatorFile}={}){
 return async({expectedMappingRevision,mapping}={})=>{
  let lock,locked=false;
  try{
   if(typeof operatorFile!=='string'||!path.isAbsolute(operatorFile)||fs.realpathSync(operatorFile)!==operatorFile||
      path.resolve(operatorFile)!==operatorFile||!integer(expectedMappingRevision)||!mapping||mapping.mappingRevision!==expectedMappingRevision+1) return false;
   const parent=path.dirname(operatorFile),d=fs.lstatSync(parent),s=fs.lstatSync(operatorFile);
   if(!d.isDirectory()||d.isSymbolicLink()||d.uid!==process.getuid()||(d.mode&0o7777)!==0o700||!s.isFile()||s.isSymbolicLink()||
      s.nlink!==1||s.uid!==process.getuid()||![0o400,0o600].includes(s.mode&0o7777)||s.size<1||s.size>1048576)return false;
   lock=operatorFile+'.room-mapping-lock';fs.mkdirSync(lock,{mode:0o700});locked=true;
   const fd=fs.openSync(operatorFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);let original,opened;
   try{opened=fs.fstatSync(fd);if(opened.ino!==s.ino||opened.dev!==s.dev||opened.size!==s.size)return false;
    const bytes=Buffer.alloc(s.size+1);let n=0;while(n<bytes.length){const count=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!count)break;n+=count;}
    if(n!==s.size)return false;original=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n));
   }finally{fs.closeSync(fd);}
   const value=JSON.parse(original),config=validateOperatorConfiguration(value);
   if(!config.enabled||config.mappingRevision!==expectedMappingRevision||!Array.isArray(mapping.oneWayUserIDs)||mapping.oneWayUserIDs.length!==2||
      new Set(mapping.oneWayUserIDs).size!==2||mapping.oneWayUserIDs.some(id=>!UUID.test(id)||!config.accounts.get(id)?.enabled)||
      !UUID.test(mapping.oneWayConversationID??'')||typeof mapping.roomID!=='string'||!/^![^\s\x00-\x1f]{1,254}$/.test(mapping.roomID)||
      config.conversations.has([...mapping.oneWayUserIDs].sort().join('/')))return false;
   const next={...value,mappingRevision:mapping.mappingRevision,
    conversations:[...value.conversations.map(x=>({...x,mappingRevision:mapping.mappingRevision})),
      {oneWayUserIDs:[...mapping.oneWayUserIDs].sort(),oneWayConversationID:mapping.oneWayConversationID,roomID:mapping.roomID,
       mappingRevision:mapping.mappingRevision,enabled:true}]};
   validateOperatorConfiguration(next);
   const after=fs.lstatSync(operatorFile);
   if(after.ino!==opened.ino||after.dev!==opened.dev||after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||after.ctimeMs!==opened.ctimeMs)return false;
   const tmp=path.join(parent,'.room-map-'+randomUUID()),out=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
   try{fs.writeFileSync(out,JSON.stringify(next));fs.fsyncSync(out);}finally{fs.closeSync(out);}
   try{fs.renameSync(tmp,operatorFile);}finally{try{fs.unlinkSync(tmp);}catch{}}
   const p=fs.openSync(parent,fs.constants.O_RDONLY);try{fs.fsyncSync(p);}finally{fs.closeSync(p);}
   return true;
  }catch{return false;}finally{if(locked)try{fs.rmdirSync(lock);}catch{}}
 };
}

