// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Run against the compiled image with NODE_ENV=production, even with rehearsal
// flags set. This never touches a database or provider.
const assert = require('node:assert/strict');
const express = require('/app/node_modules/express');
const {nativeE2EERehearsalAllowed,nativeE2EERouter} = require('/app/dist/routes/nativeE2EE');
assert.equal(process.env.NODE_ENV, 'production');
assert.equal(nativeE2EERehearsalAllowed(), false);
const app = express();
app.use('/native',nativeE2EERouter({db:{},audience:'urn:oneway:synthetic-gate-check',enabled:()=>nativeE2EERehearsalAllowed(),authenticate:(_req,_res,next)=>next()}));
const server = app.listen(0,'127.0.0.1',async()=>{
  try {
    const base='http://127.0.0.1:'+server.address().port+'/native';
    const response=await fetch(base+'/status');assert.equal(response.status,200);
    const status=await response.json();
    assert.equal(status.enabled,false);assert.equal(status.stage,'security_review_required');
    assert.equal(status.mediaEndpointVersion,1);
    assert.equal(status.prekeyRetirementVersion,1);
    assert.equal(status.deviceManagementVersion,undefined);assert.equal(status.deviceLinkVersion,undefined);
    assert.equal((await fetch(base+'/envelopes')).status,503);
    console.log(JSON.stringify({productionEnabled:false,status,deliveryStatus:503,node:process.version,arch:process.arch}));
  } catch(error){console.error(error);process.exitCode=1;}
  finally{server.close();}
});
