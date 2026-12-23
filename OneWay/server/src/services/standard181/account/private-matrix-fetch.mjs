import {createContext,fixedOrigin,bearer,localUser} from './admitted-context.mjs';
const PRIVATE_ORIGIN='http://127.0.0.1:17631';
const fail=()=>{throw new Error('private_matrix_dispatch_unavailable');};

/** Explicit co-host-only dispatch. Public identity validation stays HTTPS;
 * this narrowly pinned internal hop never becomes a public admin proxy. */
export function createPrivateMatrixFetcher({enabled=false,publicOrigin,allowedHosts,getEffectiveConfiguration,fetcher=fetch,now=()=>Date.now(),allowProvisioningWrites=false}={}) {
  const context=createContext({enabled,getEffectiveConfiguration,now});
  let origin;try{origin=fixedOrigin(publicOrigin,allowedHosts);}catch{}
  return async (input,options={})=>{
    const initial=await context.capture();if(!initial || !origin || initial.config.homeserverURL!==origin)fail();
    const url=new URL(input);
    if(url.origin!==origin || url.username || url.password || url.hash || url.search || options.redirect!=='error')fail();
    const method=options.method??'GET',pathname=url.pathname;
    let permitted=method==='POST'&&['/_matrix/client/v3/login','/_matrix/client/v3/refresh','/_matrix/client/v3/logout'].includes(pathname) ||
      method==='GET'&&pathname==='/_matrix/client/v3/account/whoami';
    const user=pathname.match(/^\/_synapse\/admin\/v2\/users\/([^/]+)$/);
    if(method==='GET'&&user){
      let id;try{id=decodeURIComponent(user[1]);}catch{fail();}
      permitted=localUser(id,origin)&&[...initial.config.accounts.values()].some(x=>x.enabled&&x.matrixUserID===id);
    }
    const room=pathname.match(/^\/_synapse\/admin\/v1\/rooms\/([^/]+)\/state$/);
    if(method==='GET'&&room){
      let id;try{id=decodeURIComponent(room[1]);}catch{fail();}
      permitted=[...initial.config.conversations.values()].some(x=>x.enabled&&x.roomID===id)||
        allowProvisioningWrites&&/^![^\s\x00-\x1f]{1,254}$/.test(id);
    }
    if(allowProvisioningWrites&&method==='GET'&&pathname==='/_synapse/admin/v1/register')permitted=true;
    if(allowProvisioningWrites&&method==='POST'){
      let body;try{body=JSON.parse(options.body);}catch{fail();}
      const mapped=id=>[...initial.config.accounts.values()].some(x=>x.enabled&&x.matrixUserID===id);
      if(pathname==='/_synapse/admin/v1/register')permitted=body?.inhibit_login===true&&body.admin===false&&
        !Object.keys(body).some(k=>!['username','password','inhibit_login','admin','nonce','mac'].includes(k))&&
        mapped('@'+body.username+':'+new URL(origin).host)&&typeof body.nonce==='string'&&typeof body.mac==='string'&&/^[a-f0-9]{40}$/.test(body.mac);
      if(pathname==='/_matrix/client/v3/createRoom')permitted=body?.visibility==='private'&&body.is_direct===true&&
        body.creation_content?.['m.federate']===false&&Array.isArray(body.invite)&&body.invite.length===2&&
        new Set(body.invite).size===2&&body.invite.every(mapped);
      const join=pathname.match(/^\/_synapse\/admin\/v1\/join\/([^/]+)$/);
      if(join){let id;try{id=decodeURIComponent(join[1]);}catch{fail();}permitted=/^![^\s\x00-\x1f]{1,254}$/.test(id)&&mapped(body?.user_id);}
      const leave=pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/leave$/);
      if(leave){let id;try{id=decodeURIComponent(leave[1]);}catch{fail();}permitted=/^![^\s\x00-\x1f]{1,254}$/.test(id)&&Object.keys(body??{}).length===0;}
    }
    if(!permitted || options.body!==undefined && (typeof options.body!=='string' || Buffer.byteLength(options.body)>65536))fail();
    const headers=new Headers(options.headers);
    for(const key of headers.keys())if(!['authorization','accept','content-type'].includes(key))fail();
    if(headers.has('authorization')&&!bearer(headers.get('authorization')))fail();
    if(!await context.same(initial))fail();
    const result=await fetcher(new URL(pathname,PRIVATE_ORIGIN),{method,headers,body:options.body,
      redirect:'error',cache:'no-store',signal:options.signal??AbortSignal.timeout(5000)});
    if(result.redirected || !await context.same(initial))fail();
    return result;
  };
}

