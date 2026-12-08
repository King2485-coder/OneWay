// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {calculateMarketplaceOrderLedger,marketplaceFeeConfiguration,type MarketplaceOrderLedgerInput,type MarketplaceFeeConfiguration} from '../marketplaceFee';
export const APPROVED_MARKETPLACE_FEE_MINOR=30;
/** A checkout quote reserves the approved fee; it does not book earned revenue or available funds. */
export function quoteMarketplaceLedger(input:MarketplaceOrderLedgerInput,config:MarketplaceFeeConfiguration=marketplaceFeeConfiguration()){
 if(config.currency!=='USD'||config.feeType!=='FIXED'||config.feeAmountMinor!==APPROVED_MARKETPLACE_FEE_MINOR||!config.active)throw new Error('marketplace_fee_configuration_unavailable');
 const quoted=calculateMarketplaceOrderLedger({...input,paymentStatus:'paid'},config);
 return {...quoted,paymentStatus:input.paymentStatus,payoutStatus:'not_eligible' as const,payoutAmountMinor:0};
}
export function marketplaceFeeState(paymentStatus:string,orderStatus:string,fullyRefunded=false,disputed=false){
 if(disputed)return 'DISPUTED';if(fullyRefunded)return 'REFUNDED';
 if(['failed','canceled','cancelled'].includes(paymentStatus))return 'REVERSED';
 return ['paid','captured'].includes(paymentStatus)&&orderStatus==='completed'?'EARNED':'PENDING';
}
