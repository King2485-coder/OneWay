import test from 'node:test';
import assert from 'node:assert/strict';
import {quantumAISettings} from '../src/services/quantumAI';
import {isPermissiveImageModel} from '../src/services/permissiveModels';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
test('only specifically reviewed permissive model variants can be selected', () => {
  const base={ONEWAY_AI_ENABLED:'true',ONEWAY_AI_BASE_URL:'http://127.0.0.1:11434'};
  for(const model of ['qwen3:14b','qwen3:30b-a3b']) {
    assert.equal(quantumAISettings({...base,ONEWAY_AI_MODEL:model})?.model,model);
  }
  for(const model of ['qwen3:unreviewed','qwen3/modified','qwen3.unknown:27b','restricted-model','__proto__']) {
    assert.equal(quantumAISettings({...base,ONEWAY_AI_MODEL:model}),null);
  }
});
test('image model availability requires a review for the exact permissive variant', () => {
  const dir=mkdtempSync(path.join(os.tmpdir(),'oneway-model-license-'));
  try {
    assert.equal(isPermissiveImageModel(dir),false);
    const manifest=JSON.stringify({files:[{path:'test-fixture.safetensors',sha256:'b'.repeat(64)}]});
    writeFileSync(path.join(dir,'oneway-artifact-manifest.json'),manifest);
    const review={model:'black-forest-labs/FLUX.2-klein-4B',license:'Apache-2.0',source:'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B',artifactManifestSHA256:createHash('sha256').update(manifest).digest('hex'),reviewedBy:'test fixture only'};
    const file=path.join(dir,'oneway-model-license.json');
    writeFileSync(file,JSON.stringify(review));assert.equal(isPermissiveImageModel(dir),true);
    writeFileSync(file,JSON.stringify({...review,model:'black-forest-labs/FLUX.2-klein-9B'}));assert.equal(isPermissiveImageModel(dir),false);
    writeFileSync(file,JSON.stringify({...review,artifactManifestSHA256:undefined}));assert.equal(isPermissiveImageModel(dir),false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
