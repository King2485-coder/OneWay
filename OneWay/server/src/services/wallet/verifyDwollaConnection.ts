// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {DwollaWalletClient,DwollaWalletError,type DwollaWalletClientConfig} from './DwollaWalletClient';

/** Operator-only, read-only connection verification. This is not payment
 * approval, customer verification, a capability grant, or a transfer test. */
export async function verifyDwollaConnection(
 env:NodeJS.ProcessEnv=process.env,
 makeClient:(config:DwollaWalletClientConfig)=>Pick<DwollaWalletClient,'verifyAccountBinding'>=config=>new DwollaWalletClient(config),
) {
 // Account identity can be checked before a webhook subscription or encrypted
 // event store exists. The expected UUID must still be independently pinned;
 // never discover it from this response and then accept it as its own proof.
 const environment=env.ONEWAY_DWOLLA_ENVIRONMENT;
 const accountId=env.ONEWAY_DWOLLA_ACCOUNT_ID?.trim().toLowerCase()??'';
 if((environment!=='sandbox'&&environment!=='production')||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(accountId))
  throw new DwollaWalletError('dwolla_connection_not_ready');
 const clientId=env.ONEWAY_DWOLLA_CLIENT_ID?.trim()??'',clientSecret=env.ONEWAY_DWOLLA_CLIENT_SECRET??'';
 if(!clientId||!clientSecret)throw new DwollaWalletError('dwolla_not_configured');
 const result=await makeClient({environment,accountId,clientId,clientSecret,allowSandboxMutations:false}).verifyAccountBinding();
 if(result.environment!==environment||result.accountId!==accountId)throw new DwollaWalletError('dwolla_binding_mismatch');
 return{provider:'dwolla',environment:result.environment,accountBindingVerified:true,executionEnabled:false,
  note:'Connection verified only. Provider program approval, customer onboarding, strong authentication and settlement reconciliation are separate.'} as const;
}
