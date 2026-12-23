import path from 'node:path';
import{createContext,bearer,localUser,fixedOrigin,fresh}from'./admitted-context.mjs';
import{readProtectedSetupBytes,readProtectedSetupJSON,inspectProtectedSetupFile,inspectProtectedSetupDirectory}from'./protected-setup-loader.mjs';
import{createDurableSetupJournal}from'./durable-setup-journal.mjs';
import{createProtectedRoomMappingCommitter}from'./protected-mapping-commit.mjs';
const PIN='a5cef0cbd84a516c4cc4275891abbadfd352ee6b';
const fields=['sourceCommit','serverName','registrationSharedSecretFile','provisionerAuthorizationFile','provisionerUserID','journalDirectory'];
const canonical=p=>typeof p==='string'&&path.isAbsolute(p)&&path.resolve(p)===p&&!p.includes('\0');
/** No paths, trust, accounts or credentials are discovered/generated. The nonsecret descriptor may be composed at startup. All files
 * and the exact runtime capability are rechecked on every secret use. */
export function createProtectedProvisioningSources({environment=process.env,getEffectiveConfiguration,
 readRuntimeCapability=async()=>null,readEnforcementReadiness=async()=>null,now=()=>Date.now()}={}){
 const context=createContext({enabled:true,getEffectiveConfiguration,now});
 const configFile=environment.ONEWAY_STANDARD_PROVISIONING_FILE,operatorFile=environment.ONEWAY_STANDARD_OPERATOR_FILE;
 const trustFile=environment.ONEWAY_STANDARD_RELEASE_TRUST_FILE,metadataFile=environment.ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE;
 const matrixOrigin=environment.ONEWAY_STANDARD_MATRIX_ORIGIN;
 const read=()=>{
  if(!canonical(configFile)||!canonical(operatorFile)||!fixedOrigin(matrixOrigin))throw Error('provisioning_unavailable');
  const value=readProtectedSetupJSON(configFile,16384);
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==fields.length||Object.keys(value).some(k=>!fields.includes(k))||
   value.sourceCommit!==PIN||value.registrationSharedSecretFile!=='/app/data/standard181/protected/registration-shared-secret'||value.serverName!==new URL(matrixOrigin).host||!localUser(value.provisionerUserID,matrixOrigin)||
   ['registrationSharedSecretFile','provisionerAuthorizationFile','journalDirectory'].some(k=>!canonical(value[k])))throw Error('provisioning_unavailable');
  const files=[configFile,operatorFile,trustFile,metadataFile,value.registrationSharedSecretFile,value.provisionerAuthorizationFile];
  if(new Set(files).size!==files.length||[configFile,operatorFile,value.registrationSharedSecretFile,value.provisionerAuthorizationFile].some(p=>path.dirname(p)===path.dirname(trustFile??'')))throw Error('provisioning_unavailable');
  inspectProtectedSetupFile(value.registrationSharedSecretFile,4096);inspectProtectedSetupFile(value.provisionerAuthorizationFile,8201);
  inspectProtectedSetupDirectory(value.journalDirectory);return value;
 };
 try{
   const selected=read(),serialized=JSON.stringify(selected);
   const current=async(initial)=>{const value=initial?await context.same(initial):await context.capture();
    return value&&value.config.homeserverURL===matrixOrigin&&!([...value.config.accounts.values()].some(x=>x.matrixUserID===selected.provisionerUserID))&&JSON.stringify(read())===serialized?value:null;};
   const capability=async()=>{
    const initial=await current();if(!initial)return null;const actual=await readRuntimeCapability();
    if(actual?.sourceCommit!==PIN||actual.serverName!==selected.serverName||actual.privateListenerOnly!==true||
      actual.registrationDisabled!==true||actual.roomCreationDisabled!==true||actual.sharedSecretRegistration!==true||
      actual.registrationSharedSecretFile!==selected.registrationSharedSecretFile||!fresh(actual,now())||!await current(initial))return null;
    return{supported:true,sharedSecretRegistration:true,sourceCommit:PIN,serverName:selected.serverName,
      checkedAtMilliseconds:now(),validUntilMilliseconds:Math.min(actual.validUntilMilliseconds,now()+30000)};
   };
   const commit=createProtectedRoomMappingCommitter({operatorFile});
   return Object.freeze({journal:createDurableSetupJournal({directory:selected.journalDirectory}),
    provisionerUserID:selected.provisionerUserID,readRegistrationCapability:capability,
    async getRegistrationSharedSecret(){
     try{const initial=await current();if(!initial||!await capability())return null;const value=new TextDecoder('utf-8',{fatal:true}).decode(readProtectedSetupBytes(selected.registrationSharedSecretFile,4096));
      // Matches upstream resolve_secret trimming. No secret is logged/returned to HTTP.
      const secret=value.trim();if(Buffer.byteLength(secret)<32||secret.includes('\0')||!await capability()||!await current(initial))return null;return secret;}catch{return null;}
    },
    async getProvisionerAuthorization(){
     try{const initial=await current();if(!initial)return null;const value=new TextDecoder('utf-8',{fatal:true}).decode(readProtectedSetupBytes(selected.provisionerAuthorizationFile,8201)).replace(/\r?\n$/,'');
      return bearer(value)&&await current(initial)?value:null;}catch{return null;}
    },
    async readEnforcementReadiness(input){const initial=await current();if(!initial)return null;const value=await readEnforcementReadiness(input);return await current(initial)?value:null;},
    async commitRoomMapping(input){const initial=await current();return !!initial&&await commit(input);},
   });
 }catch{return null;}
}
export function createProtectedProvisioningDependencyLoader(options={}){
 return async()=>{const value=createProtectedProvisioningSources(options);
  if(!value)return null;return await value.readRegistrationCapability()?value:null;};
}

