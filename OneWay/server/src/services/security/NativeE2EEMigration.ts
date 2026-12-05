// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {PrismaClient} from '@prisma/client';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
function migrationStatements():string[]{
  // Both source and dist live three levels beneath the server root.
  const sql=['20261204000000_native_e2ee_foundation','20261205020000_native_attachment_transport','20261205030000_native_attachment_capability','20261205040000_native_directory_history','20261205050000_native_historical_enqueue','20261205060000_native_revocation_reconciliation','20261205070000_native_media_endpoints','20261205080000_native_prekey_retirement'].map(name=>readFileSync(resolve(__dirname,'../../../prisma/migrations',name,'migration.sql'),'utf8')).join('\n');
  return sql.replace(/^--.*$/gm,'').replace(/^BEGIN IMMEDIATE;|^COMMIT;/gm,'')
    .replace('ALTER TABLE "Conversation" ADD COLUMN "nativeE2EERequired" BOOLEAN NOT NULL DEFAULT false;','')
    .split(/;\s*\n(?=\s*(?:CREATE|$))/).map(s=>s.trim()).filter(Boolean)
    .map(s=>s.replace(/CREATE (TABLE|UNIQUE INDEX|INDEX) /,'CREATE $1 IF NOT EXISTS '));
}
const canonicalSQL=(sql:string)=>sql.replace(/IF NOT EXISTS /g,'').replace(/[;\s]/g,'').toLowerCase();
/** Explicit additive SQLite deployment step. Never runs during module import. */
export async function applyNativeE2EEFoundation(db:PrismaClient):Promise<void>{
  const statements=migrationStatements();
  await db.$transaction(async tx=>{
    const columns=await tx.$queryRawUnsafe<{name:string;type:string;notnull:number;dflt_value:string|null}[]>('PRAGMA table_info("Conversation")');
    if(!columns.some(c=>c.name==='id'))throw new Error('native_migration_conversation_missing');
    const column=columns.find(c=>c.name==='nativeE2EERequired');
    if(column && (column.type!=='BOOLEAN'||Number(column.notnull)!==1||!['false','0'].includes(column.dflt_value||'')))throw new Error('native_migration_column_conflict');
    if(!column)await tx.$executeRawUnsafe('ALTER TABLE "Conversation" ADD COLUMN "nativeE2EERequired" BOOLEAN NOT NULL DEFAULT false');
    for(const statement of statements){
      const object=statement.match(/^CREATE (?:TABLE|UNIQUE INDEX|INDEX|TRIGGER) IF NOT EXISTS "(NativeE2EE\w+)"/);
      if(!object)throw new Error('native_migration_statement_invalid');
      const existing=await tx.$queryRawUnsafe<{sql:string}[]>('SELECT sql FROM sqlite_master WHERE name=?',object[1]);
      if(existing.length && canonicalSQL(existing[0].sql)!==canonicalSQL(statement))throw new Error('native_migration_definition_conflict');
      await tx.$executeRawUnsafe(statement);
    }
    for(const statement of statements){
      const table=statement.match(/CREATE TABLE IF NOT EXISTS "(NativeE2EE\w+)"/);
      if(!table)continue;
      const expected=[...statement.matchAll(/^\s+"(\w+)" (TEXT|BLOB|INTEGER|BOOLEAN|DATETIME)/gm)].map(m=>[m[1],m[2]]);
      const actual=await tx.$queryRawUnsafe<{name:string;type:string}[]>('PRAGMA table_info("'+table[1]+'")');
      if(JSON.stringify(actual.map(c=>[c.name,c.type]))!==JSON.stringify(expected))throw new Error('native_migration_table_conflict');
    }
    const violations=await tx.$queryRawUnsafe<unknown[]>('PRAGMA foreign_key_check');
    if(violations.length)throw new Error('native_migration_foreign_key_violation');
  },{maxWait:5000,timeout:30000});
}
if(require.main===module){
  const db=new PrismaClient();
  applyNativeE2EEFoundation(db).then(()=>console.log('[oneway] Native encryption schema ready; activation unchanged.'))
    .catch(()=>{console.error('[oneway] Native encryption migration failed; refusing startup.');process.exitCode=1;})
    .finally(()=>db.$disconnect());
}
