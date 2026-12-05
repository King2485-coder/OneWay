// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Run only in the existing private server environment after the owner supplies
// its approved provider application credentials. Never takes secrets as argv.
const {verifyDwollaConnection}=require('../dist/services/wallet/verifyDwollaConnection.js');
verifyDwollaConnection().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{
 const codes=new Set(['dwolla_connection_not_ready','dwolla_not_configured','dwolla_binding_mismatch','dwolla_account_binding_mismatch','dwolla_invalid_response','dwolla_request_failed','dwolla_unauthorized','dwolla_timeout']);
 process.stderr.write(JSON.stringify({provider:'dwolla',connectionVerified:false,executionEnabled:false,error:codes.has(error?.code)?error.code:'dwolla_connection_verification_failed'})+'\n');
 process.exitCode=1;
});
