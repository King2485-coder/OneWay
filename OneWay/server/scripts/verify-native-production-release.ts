// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Read-only evidence preflight. It never writes approval or changes admission.
import 'dotenv/config';
import {nativeProductionAdmission} from '../src/services/security/NativeProductionAdmission';
const release=nativeProductionAdmission();
if(!release){console.log(JSON.stringify({ready:false,stage:'release_evidence_required',message:'A trusted signed approval and the exact protected security, export and binary-provenance records are required. No settings were changed.'}));process.exitCode=2;}
else console.log(JSON.stringify({ready:true,stage:'verified_release_evidence',serverCommit:release.serverCommit,iosExecutableSHA256:release.iosExecutableSHA256,iosPackageSHA256:release.iosPackageSHA256,scope:release.scope,message:'Evidence validation only. This command does not deploy, submit or enable a release.'}));
