// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {DwollaWalletClient,DwollaWalletError,type DwollaWalletClientConfig} from './DwollaWalletClient';
import {requireDwollaWebhookSetup} from './DwollaWebhookInbox';

/** Operator-only, read-only connection verification. This is not payment
 * approval, customer verification, a capability grant, or a transfer test. */
export async function verifyDwollaConnection(
 env:NodeJS.ProcessEnv=process.env,
 makeClient:(config:DwollaWalletClientConfig)=>Pick<DwollaWalletClient,'verifyAccountBinding'>=config=>new DwollaWalletClient(config),
) {
 const setup=requireDwollaWebhookSetup(env);
 const clientId=env.ONEWAY_DWOLLA_CLIENT_ID?.trim()??'',clientSecret=env.ONEWAY_DWOLLA_CLIENT_SECRET??'';
 if(!clientId||!clientSecret)throw new DwollaWalletError('dwolla_not_configured');
 const result=await makeClient({environment:setup.environment,accountId:setup.accountId,clientId,clientSecret,allowSandboxMutations:false}).verifyAccountBinding();
 if(result.environment!==setup.environment||result.accountId!==setup.accountId)throw new DwollaWalletError('dwolla_binding_mismatch');
 return{provider:'dwolla',environment:result.environment,accountBindingVerified:true,executionEnabled:false,
  note:'Connection verified only. Provider program approval, customer onboarding, strong authentication and settlement reconciliation are separate.'} as const;
}
