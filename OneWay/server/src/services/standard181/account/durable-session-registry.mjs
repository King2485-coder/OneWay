import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {UUID, integer} from './admitted-context.mjs';
const branded = new WeakSet();
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = () => {throw new Error('session_registry_unavailable');};
const ID = /^[a-f0-9]{64}$/;
const stamp = s => [s.dev,s.ino,s.size,s.mode,s.uid,s.nlink,s.mtimeNs,s.ctimeNs].join(':');
export function requireDurableSessionRegistry(value) {if (!branded.has(value)) fail(); return value;}
export function createDurableSessionRegistry({directory, maximumRecords = 256, maximumPendingPerOwner = 2, now = () => Date.now()} = {}) {
  if (!integer(maximumRecords) || maximumRecords < 4 || maximumRecords > 4096 ||
      !integer(maximumPendingPerOwner) || maximumPendingPerOwner < 1 || maximumPendingPerOwner > 4) fail();
  const check = () => {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.resolve(directory) !== directory || fs.realpathSync(directory) !== directory) fail();
    const s = fs.lstatSync(directory, {bigint:true});
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(process.getuid()) || (s.mode & 0o7777n) !== 0o700n) fail();
  };
  const filename = (kind,id) => {
    if (!['bootstrap','binding','revocation','epoch'].includes(kind) || !(['binding','epoch'].includes(kind) ? UUID.test(id) : ID.test(id))) fail();
    return path.join(directory,kind+'-'+id+'.json');
  };
  const read = (kind,id) => {
    check(); const file = filename(kind,id); let before;
    try {before=fs.lstatSync(file,{bigint:true});} catch(e) {if(e.code==='ENOENT')return null;throw e;}
    if (!before.isFile() || before.isSymbolicLink() || before.nlink!==1n || before.uid!==BigInt(process.getuid()) ||
        ![0o400n,0o600n].includes(before.mode&0o7777n) || before.size<1n || before.size>16384n) fail();
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    let bytes;
    try {
      if(stamp(fs.fstatSync(fd,{bigint:true}))!==stamp(before))fail();
      bytes=Buffer.alloc(Number(before.size)+1);let n=0;
      while(n<bytes.length){const count=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!count)break;n+=count;}
      if(BigInt(n)!==before.size || stamp(fs.fstatSync(fd,{bigint:true}))!==stamp(before))fail();
      bytes=bytes.subarray(0,n);
    } finally {fs.closeSync(fd);}
    if(stamp(fs.lstatSync(file,{bigint:true}))!==stamp(before))fail();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  };
  const syncDirectory = () => {const fd=fs.openSync(directory,fs.constants.O_RDONLY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
  const list = kind => {
    check(); const names=fs.readdirSync(directory).filter(n=>n.endsWith('.json'));
    if(names.length>maximumRecords)fail();
    for(const n of names)if(!/^((bootstrap|revocation)-[a-f0-9]{64}|(binding|epoch)-[a-f0-9-]{36})\.json$/.test(n))fail();
    return names.filter(n=>n.startsWith(kind+'-')).map(n=>read(kind,n.slice(kind.length+1,-5)));
  };
  const write = (kind,id,value,create=false) => {
    check(); const file=filename(kind,id),bytes=Buffer.from(JSON.stringify(value));
    if(bytes.length>16384)fail();
    if(create && fs.readdirSync(directory).filter(n=>n.endsWith('.json')).length>=maximumRecords)fail();
    const temporary=path.join(directory,'.pending-'+randomUUID());
    let fd;
    try {
      fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
      fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      if(create){
        // link is create-only; no existing operation/binding can be overwritten.
        fs.linkSync(temporary,file);fs.unlinkSync(temporary);
      }else fs.renameSync(temporary,file);
      syncDirectory();
    }finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(temporary);}catch{}}
  };
  const allocation = action => {
    check();const lock=path.join(directory,'.allocation');
    fs.mkdirSync(lock,{mode:0o700});syncDirectory();
    try{return action();}finally{fs.rmdirSync(lock);syncDirectory();}
  };
  const ownerState=ownerID=>{if(!UUID.test(ownerID??''))fail();const value=read('epoch',ownerID);
    if(!value)return{sessionEpoch:0,revokedIssuedAtOrBeforeMilliseconds:0};
    if(value.ownerID!==ownerID||!integer(value.sessionEpoch)||!integer(value.revokedIssuedAtOrBeforeMilliseconds))fail();return value;};
  const revoked=record=>{const state=ownerState(record.ownerID);return record.ownerSessionEpoch!==state.sessionEpoch||
    (state.revokedIssuedAtOrBeforeMilliseconds>0&&(!integer(record.oneWayIssuedAtMilliseconds)||record.oneWayIssuedAtMilliseconds<=state.revokedIssuedAtOrBeforeMilliseconds))||
    !!read('revocation',hash(record.ownerID+'\0'+record.oneWaySessionID));};
  const value = Object.freeze({
    ownerRevocationState(ownerID){return ownerState(ownerID);},
    revokeOwnerSessions(ownerID){if(!UUID.test(ownerID??''))return null;return allocation(()=>{
      const previous=ownerState(ownerID),sessionEpoch=previous.sessionEpoch+1;
      if(!integer(sessionEpoch))fail();
      // Barrier is committed first. A crash during later cleanup cannot revive
      // any old binding or an unseen JWT issued in this or an earlier second.
      write('epoch',ownerID,{ownerID,sessionEpoch,revokedIssuedAtOrBeforeMilliseconds:Math.max(previous.revokedIssuedAtOrBeforeMilliseconds,Math.floor(now()/1000)*1000)},previous.sessionEpoch===0&&!read('epoch',ownerID));
      for(const record of list('binding'))if(record.ownerID===ownerID&&record.state==='ACTIVE')
        write('binding',record.bindingID,{...record,state:'REVOKED',bindingVersion:record.bindingVersion+1});
      for(const record of list('bootstrap'))if(record.ownerID===ownerID&&['PENDING','CLAIMED'].includes(record.state))
        write('bootstrap',hash(record.deviceID),{...record,state:'REJECTED'});
      return{sessionEpoch};
    });},
    createBootstrap(record) {
      if(!UUID.test(record?.bootstrapID??'') || !UUID.test(record?.ownerID??'') || !UUID.test(record?.deviceID??'') ||
          record.state!=='PENDING' || !integer(record.expiresAtMilliseconds) || record.expiresAtMilliseconds<=now() ||
          record.expiresAtMilliseconds>now()+60000)fail();
      return allocation(()=>{
        if(revoked(record))return false;
        const existing=list('bootstrap');
        if(existing.filter(x=>x.ownerID===record.ownerID && ['PENDING','CLAIMED'].includes(x.state) && x.expiresAtMilliseconds>now()).length>=maximumPendingPerOwner)fail();
        write('bootstrap',hash(record.deviceID),record,true);return true;
      });
    },
    peekBootstrap(deviceID){return UUID.test(deviceID??'')?read('bootstrap',hash(deviceID)):null;},
    claimBootstrap(deviceID) {
      const id=hash(deviceID),record=read('bootstrap',id);
      if(!record || record.state!=='PENDING' || !integer(record.expiresAtMilliseconds) ||
          record.expiresAtMilliseconds<=now() || record.expiresAtMilliseconds>now()+60000 || record.deviceID!==deviceID)return null;
      const claimID=randomUUID();write('bootstrap',id,{...record,state:'CLAIMED',claimID});return {...record,state:'CLAIMED',claimID};
    },
    finishBootstrap(deviceID,claimID,state) {
      if(!['REJECTED','UNKNOWN'].includes(state))fail();
      const id=hash(deviceID),record=read('bootstrap',id);
      if(!record || record.state!=='CLAIMED' || record.claimID!==claimID)return false;
      write('bootstrap',id,{...record,state});return true;
    },
    commitLogin(deviceID,claimID,binding) {
      return allocation(()=>{
        const id=hash(deviceID),record=read('bootstrap',id);
        if(!record || revoked(record) || revoked(binding) || record.state!=='CLAIMED' || record.claimID!==claimID || record.expiresAtMilliseconds<=now() ||
            binding.ownerID!==record.ownerID || binding.matrixDeviceID!==deviceID || binding.matrixUserID!==record.matrixUserID ||
            binding.oneWaySessionID!==record.oneWaySessionID || binding.mappingRevision!==record.mappingRevision ||
            binding.accountVersion!==record.accountVersion || binding.sessionEpoch!==record.sessionEpoch ||
            !UUID.test(binding.bindingID??'') || binding.bindingVersion!==1 || !ID.test(binding.tokenHash??''))return false;
        write('binding',binding.bindingID,{...binding,state:'PENDING'},true);
        write('bootstrap',id,{...record,state:'CONSUMED',bindingID:binding.bindingID});
        write('binding',binding.bindingID,{...binding,state:'ACTIVE'});return true;
      });
    },
    bindExisting(binding) {
      return allocation(()=>{
        if(!UUID.test(binding.bindingID??'') || !ID.test(binding.tokenHash??'') || revoked(binding))return false;
        const conflict=list('binding').find(x=>x.state==='ACTIVE' && (x.tokenHash===binding.tokenHash ||
          x.matrixUserID===binding.matrixUserID && x.matrixDeviceID===binding.matrixDeviceID));
        if(conflict && (conflict.ownerID!==binding.ownerID || conflict.matrixUserID!==binding.matrixUserID ||
            conflict.matrixDeviceID!==binding.matrixDeviceID))return false;
        if(conflict){const same=['ownerID','matrixUserID','matrixDeviceID','oneWaySessionID','mappingRevision','accountVersion','sessionEpoch','ownerSessionEpoch','oneWayIssuedAtMilliseconds','oneWayExpiresAtMilliseconds','tokenHash'].every(k=>conflict[k]===binding[k]);
          write('binding',conflict.bindingID,{...conflict,...binding,bindingID:conflict.bindingID,bindingVersion:conflict.bindingVersion+(same?0:1),state:'ACTIVE'});return true;}
        write('binding',binding.bindingID,{...binding,state:'ACTIVE'},true);return true;
      });
    },
    findByTokenHash(tokenHash){return ID.test(tokenHash??'')?list('binding').find(x=>x.state==='ACTIVE'&&x.tokenHash===tokenHash)??null:null;},
    findAnyByTokenHash(tokenHash,oneWaySessionID){
      if(!ID.test(tokenHash??''))return null;
      const matches=list('binding').filter(x=>['ACTIVE','REVOKED'].includes(x.state)&&x.tokenHash===tokenHash&&
        (oneWaySessionID===undefined||x.oneWaySessionID===oneWaySessionID));
      return matches.find(x=>x.state==='ACTIVE')??matches[0]??null;
    },
    findByRefreshHash(refreshHash){return ID.test(refreshHash??'')?list('binding').find(x=>x.state==='ACTIVE'&&x.refreshHash===refreshHash)??null:null;},
    rotate(bindingID,version,update) {
      const record=read('binding',bindingID);
      if(!record || revoked(record) || record.state!=='ACTIVE' || record.bindingVersion!==version || !ID.test(update.tokenHash??''))return false;
      write('binding',bindingID,{...record,...update,bindingVersion:version+1});return true;
    },
    revoke(bindingID,version) {
      const record=read('binding',bindingID);
      if(!record || record.state!=='ACTIVE' || record.bindingVersion!==version)return false;
      write('binding',bindingID,{...record,state:'REVOKED',bindingVersion:version+1});return true;
    },
    isOneWaySessionRevoked(ownerID,oneWaySessionID,issuedAtMilliseconds) {
      if(!UUID.test(ownerID??'') || !ID.test(oneWaySessionID??''))return true;
      const barrier=ownerState(ownerID).revokedIssuedAtOrBeforeMilliseconds;
      return (barrier>0&&(!integer(issuedAtMilliseconds)||issuedAtMilliseconds<=barrier))||!!read('revocation',hash(ownerID+'\0'+oneWaySessionID));
    },
    revokeOneWaySession(ownerID,oneWaySessionID) {
      if(!UUID.test(ownerID??'') || !ID.test(oneWaySessionID??''))return false;
      return allocation(()=>{
        const id=hash(ownerID+'\0'+oneWaySessionID);
        if(!read('revocation',id))write('revocation',id,{ownerID,oneWaySessionID,revokedAtMilliseconds:now()},true);
        for(const record of list('binding'))if(record.ownerID===ownerID && record.oneWaySessionID===oneWaySessionID && record.state==='ACTIVE')
          write('binding',record.bindingID,{...record,state:'REVOKED',bindingVersion:record.bindingVersion+1});
        for(const record of list('bootstrap'))if(record.ownerID===ownerID && record.oneWaySessionID===oneWaySessionID && ['PENDING','CLAIMED'].includes(record.state))
          write('bootstrap',hash(record.deviceID),{...record,state:'REJECTED'});
        return true;
      });
    },
  });branded.add(value);return value;
}

