import fs from 'node:fs';import path from 'node:path';import{randomUUID}from'node:crypto';
import{UUID}from'./admitted-context.mjs';
const values=new WeakSet(),HASH=/^[a-f0-9]{64}$/;
export function requireSetupJournal(value){if(!values.has(value))throw Error('setup_journal_required');return value;}
export function createDurableSetupJournal({directory,maximumOperations=64}={}){
 const check=()=>{if(typeof directory!=='string'||!path.isAbsolute(directory)||path.resolve(directory)!==directory||fs.realpathSync(directory)!==directory)throw Error('unsafe_journal');
  const s=fs.lstatSync(directory);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o7777)!==0o700)throw Error('unsafe_journal');};
 const file=id=>{if(!UUID.test(id??''))throw Error('invalid_operation');return path.join(directory,id+'.json');};
 const read=id=>{check();const p=file(id);let s;try{s=fs.lstatSync(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o7777)!==0o600||s.size<1||s.size>16384)throw Error('unsafe_journal');
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const o=fs.fstatSync(fd);if(o.ino!==s.ino||o.dev!==s.dev||o.size!==s.size)throw Error('changed_journal');
   const bytes=Buffer.alloc(s.size+1);let n=0;while(n<bytes.length){const count=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!count)break;n+=count;}
   if(n!==s.size)throw Error('changed_journal');const raw=bytes.subarray(0,n),a=fs.fstatSync(fd),end=fs.lstatSync(p);
   if(a.size!==s.size||a.mtimeMs!==s.mtimeMs||a.ctimeMs!==s.ctimeMs||end.ino!==s.ino||end.dev!==s.dev)throw Error('changed_journal');
   return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}finally{fs.closeSync(fd);}};
 const write=(id,v,create=false)=>{check();const p=file(id),tmp=path.join(directory,'.pending-'+randomUUID()),bytes=Buffer.from(JSON.stringify(v));
  if(bytes.length>16384)throw Error('journal_bound');const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  try{if(create){fs.linkSync(tmp,p);fs.unlinkSync(tmp);}else fs.renameSync(tmp,p);const d=fs.openSync(directory,fs.constants.O_RDONLY);try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
  finally{try{fs.unlinkSync(tmp);}catch{}}};
 const all=()=>{check();const names=fs.readdirSync(directory).filter(x=>x.endsWith('.json'));
  if(names.length>maximumOperations)throw Error('journal_bound');return names.map(name=>read(name.slice(0,-5)));};
 const scope=(value,owners,conversationID)=>value.kind==='CREATE_ROOM'&&value.oneWayConversationID===conversationID&&
  JSON.stringify([...(value.owners??[])].sort())===JSON.stringify([...owners].sort());
 const roomPending=(owners,conversationID)=>all().some(value=>scope(value,owners,conversationID)&&['CLAIMED','UNKNOWN'].includes(value.state));
 const allocation=action=>{check();const p=path.join(directory,'.allocation');fs.mkdirSync(p,{mode:0o700});
  const sync=()=>{const fd=fs.openSync(directory,fs.constants.O_RDONLY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
  sync();try{return action();}finally{fs.rmdirSync(p);sync();}};
 const api=Object.freeze({
  roomScopePending(owners,conversationID){if(!Array.isArray(owners)||owners.length!==2||owners.some(x=>!UUID.test(x??''))||!UUID.test(conversationID??''))return true;
   return roomPending(owners,conversationID);},
  accountConsents(ownerID,mappingRevision){check();if(!UUID.test(ownerID??''))return[];
   const names=fs.readdirSync(directory).filter(x=>x.endsWith('.json'));if(names.length>maximumOperations)return[];
   return names.map(name=>read(name.slice(0,-5))).filter(x=>x.state==='COMPLETE'&&x.kind==='REGISTER_ACCOUNT'&&
    x.owners?.length===1&&x.owners[0]===ownerID&&x.mappingRevision===mappingRevision);},
  claim(plan){return allocation(()=>{if(!HASH.test(plan?.fingerprint??''))throw Error('invalid_plan');const prior=read(plan.operationID);
   if(prior)return prior.fingerprint===plan.fingerprint&&prior.state==='COMPLETE'?{state:'ALREADY_COMPLETE',result:prior.result}:{state:'HELD'};
   if(plan.kind==='CREATE_ROOM'&&roomPending(plan.owners,plan.oneWayConversationID))return{state:'HELD'};
   if(!Number.isSafeInteger(maximumOperations)||maximumOperations<1||maximumOperations>1024||fs.readdirSync(directory).filter(x=>x.endsWith('.json')).length>=maximumOperations)return{state:'HELD'};
   write(plan.operationID,{...plan,state:'CLAIMED',steps:[]},true);return{state:'CLAIMED'};});},
  intent(id,fingerprint,step){const value=read(id);if(value?.state!=='CLAIMED'||value.fingerprint!==fingerprint||value.steps.length>=16||!/^[A-Z_]{1,40}$/.test(step))return false;
   write(id,{...value,steps:[...value.steps,step]});return true;},
  finish(id,fingerprint,state,result){const value=read(id);if(value?.state!=='CLAIMED'||value.fingerprint!==fingerprint||!['COMPLETE','UNKNOWN','REJECTED'].includes(state))return false;
   write(id,{...value,state,...(state==='COMPLETE'?{result}:{} )});return true;},
 });values.add(api);return api;
}

