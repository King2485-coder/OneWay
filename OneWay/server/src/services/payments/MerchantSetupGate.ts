import {z} from 'zod';

// This grant permits seller setup only. It never authorizes checkout or a charge.
const grantSchema=z.object({sellerUserId:z.string().uuid(),shopId:z.string().uuid(),platformAccountId:z.string().startsWith('acct_'),expiresAt:z.string().datetime()}).strict();
export async function merchantSetupAllowed(sellerUserId:string,shopId:string|undefined,retrievePlatform:()=>Promise<{id?:unknown}>,env:NodeJS.ProcessEnv=process.env,now=Date.now()):Promise<boolean>{
 const mode=(env.STRIPE_ENV??env.STRIPE_ENVIRONMENT??(env.NODE_ENV==='production'?'production':'sandbox')).toLowerCase();
 const liveMode=['production','live'].includes(mode),liveKey=/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY?.trim()??'');
 if(!liveMode&&!liveKey)return true;
 if(!liveMode||!liveKey)return false;
 let input:unknown;try{input=JSON.parse(env.ONEWAY_LIVE_SELLER_SETUP_APPROVAL??'');}catch{return false;}
 const parsed=grantSchema.safeParse(input);if(!parsed.success)return false;
 const g=parsed.data,expiry=Date.parse(g.expiresAt);
 if(g.sellerUserId!==sellerUserId||g.shopId!==shopId||expiry<=now||expiry-now>3600000)return false;
 try{return (await retrievePlatform()).id===g.platformAccountId;}catch{return false;}
}
