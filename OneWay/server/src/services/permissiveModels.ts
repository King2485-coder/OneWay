// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Reviewed model families/variants, not a prefix match allowing arbitrary weights.
// Deployment must also verify the served artifact and preserve upstream notices.
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
export const permissiveTextModels = Object.freeze({
  'qwen3:14b': {license:'Apache-2.0', source:'https://huggingface.co/Qwen/Qwen3-14B'},
  'qwen3:30b-a3b': {license:'Apache-2.0', source:'https://huggingface.co/Qwen/Qwen3-30B-A3B'},
});
export function isPermissiveTextModel(model: string): boolean {
  return Object.hasOwn(permissiveTextModels, model);
}

// A local image model must carry an explicit deployment review record. Merely
// existing on disk or containing "flux" in its path is not license evidence.
export function isPermissiveImageModel(modelPath?: string): boolean {
  if (!modelPath) return false;
  try {
    const text=readFileSync(path.join(modelPath,'oneway-model-license.json'),'utf8');
    if (text.length>16384) return false;
    const review=JSON.parse(text);
    const manifest=readFileSync(path.join(modelPath,'oneway-artifact-manifest.json'));
    if (manifest.length>1024*1024) return false;
    const recorded=JSON.parse(manifest.toString('utf8'));
    return review.model==='black-forest-labs/FLUX.2-klein-4B' && review.license==='Apache-2.0' &&
      review.source==='https://huggingface.co/black-forest-labs/FLUX.2-klein-4B' &&
      createHash('sha256').update(manifest).digest('hex')===review.artifactManifestSHA256 &&
      Array.isArray(recorded.files) && recorded.files.length>0 &&
      typeof review.reviewedBy==='string' && review.reviewedBy.trim().length>0;
  } catch { return false; }
}
