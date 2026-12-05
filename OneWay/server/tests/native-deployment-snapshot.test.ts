// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {PrismaClient} from '@prisma/client';
import {snapshotBeforeNativeUpgrade} from '../src/services/security/NativeDeploymentSnapshot';
test('pre-upgrade snapshot is consistent, private, preserves prior backups and stops after upgrade',async()=>{
 const folder=mkdtempSync(join(tmpdir(),'native-deploy-')),path=join(folder,'before.db'),db=new PrismaClient({datasources:{db:{url:'file:'+path}}});let copy:PrismaClient|undefined;
 try{
  await db.$executeRawUnsafe('CREATE TABLE "Example" ("id" TEXT PRIMARY KEY,"value" TEXT)');
  await db.$executeRawUnsafe('INSERT INTO "Example" VALUES (?,?)','original','synthetic');
  const snapshot=(await snapshotBeforeNativeUpgrade(db,path))!;assert.ok(snapshot);
  assert.equal(statSync(snapshot).mode&0o777,0o600);assert.equal(statSync(dirname(snapshot)).mode&0o777,0o700);
  await db.$executeRawUnsafe('INSERT INTO "Example" VALUES (?,?)','later','synthetic');
  copy=new PrismaClient({datasources:{db:{url:'file:'+snapshot}}});
  assert.deepEqual(await copy.$queryRawUnsafe('SELECT "id","value" FROM "Example"'),[{id:'original',value:'synthetic'}]);
  const next=await snapshotBeforeNativeUpgrade(db,path);assert.notEqual(next,snapshot);assert.equal(readdirSync(dirname(snapshot)).length,2);
  await db.$executeRawUnsafe('CREATE TABLE "NativeE2EEPrekeyRetirement" ("id" TEXT PRIMARY KEY)');
  assert.equal(await snapshotBeforeNativeUpgrade(db,path),null);assert.equal(readdirSync(dirname(snapshot)).length,2);
 }finally{await copy?.$disconnect();await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});
test('snapshot refuses a missing or relative target without creating a replacement database',async()=>{
 const folder=mkdtempSync(join(tmpdir(),'native-deploy-refuse-')),path=join(folder,'missing.db'),db=new PrismaClient({datasources:{db:{url:'file:'+path}}});
 try{await assert.rejects(snapshotBeforeNativeUpgrade(db,path),/existing_database_required/);await assert.rejects(snapshotBeforeNativeUpgrade(db,'relative.db'),/existing_database_required/);assert.deepEqual(readdirSync(folder),[]);}
 finally{await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});
