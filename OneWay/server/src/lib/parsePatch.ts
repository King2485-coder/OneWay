// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {z} from 'zod';

/** Zod 4 applies inner defaults even after object.partial(). A PATCH must only
 * change explicitly supplied fields: omitted consent, publication, inventory,
 * billing and other settings must never be reset by schema defaults. */
export function parsePatch<S extends z.ZodType>(schema:S,input:unknown):z.ZodSafeParseResult<z.output<S>> {
  const parsed=schema.safeParse(input);
  if(!parsed.success||!input||typeof input!=='object'||Array.isArray(input)||
    !parsed.data||typeof parsed.data!=='object'||Array.isArray(parsed.data))return parsed;
  return {success:true,data:Object.fromEntries(Object.entries(parsed.data).filter(([key])=>Object.prototype.hasOwnProperty.call(input,key))) as z.output<S>};
}
export function requirePatch<S extends z.ZodType>(schema:S,input:unknown):z.output<S> {
  const parsed=parsePatch(schema,input);
  if(!parsed.success)throw parsed.error;
  return parsed.data;
}
