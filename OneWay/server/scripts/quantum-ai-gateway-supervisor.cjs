const {spawn}=require('node:child_process');
const {readFileSync,writeFileSync}=require('node:fs');
const path=require('node:path');
const root=__dirname;
const secret=readFileSync(path.join(root,'gateway-secret.txt'),'utf8').trim();
if(secret.length<32) throw Error('Gateway authentication missing');
let stopping=false, origin, timer;
const gateway=spawn(process.execPath,[path.join(root,'src/services/gateway.cjs')],{env:{...process.env,NODE_ENV:'production',ONEWAY_AI_GATEWAY_SECRET:secret},stdio:['ignore','inherit','inherit']});
const tunnel=spawn('/Users/king/.local/bin/cloudflared',['tunnel','--no-autoupdate','--protocol','http2','--url','http://127.0.0.1:4319'],{stdio:['ignore','pipe','pipe']});
let buffer='';
async function register(){
 if(!origin||stopping)return;
 try {
  const r=await fetch('https://api.oneway.is/api/quantum-ai/gateway-register',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({origin}),signal:AbortSignal.timeout(15000)});
  if(r.status===204&&!register.ready){register.ready=true;console.log('OneWay Mac AI connection registered.');}
  else if(r.status!==204&&register.ready){register.ready=false;console.log('OneWay Mac AI connection awaiting server.');}
 }catch{register.ready=false;}
}
function inspect(chunk){buffer=(buffer+chunk.toString()).slice(-12000);const m=buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);if(m&&m[0]!==origin){origin=m[0];writeFileSync(path.join(root,'gateway-origin.txt'),origin,{mode:0o600});register.ready=false;console.log('Authenticated AI tunnel established.');register();}}
tunnel.stdout.on('data',inspect);tunnel.stderr.on('data',inspect);
timer=setInterval(register,30000);
function stop(code=0){if(stopping)return;stopping=true;clearInterval(timer);gateway.kill('SIGTERM');tunnel.kill('SIGTERM');setTimeout(()=>process.exit(code),500).unref();}
gateway.on('exit',()=>stop(1));tunnel.on('exit',()=>stop(1));
gateway.on('error',()=>stop(1));tunnel.on('error',()=>stop(1));
process.on('SIGTERM',()=>stop());process.on('SIGINT',()=>stop());
