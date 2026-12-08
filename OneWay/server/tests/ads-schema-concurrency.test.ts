// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Synthetic local SQLite only; no provider API or credentials.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Prisma,PrismaClient} from '@prisma/client';
import {ensureAdsTables} from '../src/services/ads/AdsTables';

const firstColumn='associatedProfileId';
function sqlError(message:string,code='P2010',sqliteCode='1') {
  return new Prisma.PrismaClientKnownRequestError('Synthetic raw-query failure',{
    code,clientVersion:Prisma.prismaVersion.client,meta:{code:sqliteCode,message},
  });
}

test('ads schema initialization accepts only a verified concurrent SQLite column addition',{timeout:30000},async(t)=>{
  // These failures run before the successful initializer can set its completion cache.
  const cases=[
    {name:'unrelated SQL failure',error:sqlError('not authorized'),fresh:[],reads:1},
    {name:'duplicate protected column name',error:sqlError('duplicate column name: nativeE2EERequired'),fresh:[{name:'nativeE2EERequired'}],reads:1},
    {name:'different Prisma error code',error:sqlError(`duplicate column name: ${firstColumn}`,'P2002'),fresh:[{name:firstColumn}],reads:1},
    {name:'different SQLite error code',error:sqlError(`duplicate column name: ${firstColumn}`,'P2010','23'),fresh:[{name:firstColumn}],reads:1},
    {name:'untyped duplicate error',error:new Error(`duplicate column name: ${firstColumn}`),fresh:[{name:firstColumn}],reads:1},
    {name:'duplicate without a freshly confirmed target column',error:sqlError(`duplicate column name: ${firstColumn}`),fresh:[{name:'nativeE2EERequired'}],reads:2},
  ];
  for(const scenario of cases)await t.test(scenario.name,async()=>{
    let reads=0;
    const db={
      $queryRawUnsafe:async()=>++reads===1?[]:scenario.fresh,
      $executeRawUnsafe:async(sql:string)=>{if(sql.startsWith('ALTER TABLE'))throw scenario.error;return 0;},
    }as unknown as PrismaClient;
    await assert.rejects(ensureAdsTables(db),(error:unknown)=>error===scenario.error);
    assert.equal(reads,scenario.reads);
  });

  await t.test('two independent SQLite clients both observe absence before one loses the DDL race',async()=>{
    const directory=mkdtempSync(join(tmpdir(),'oneway-ads-schema-race-'));
    const database='file:'+join(directory,'synthetic.db');
    const clients=[new PrismaClient({datasources:{db:{url:database}}}),new PrismaClient({datasources:{db:{url:database}}})];
    const target='ALTER TABLE "AdImpression" ADD COLUMN "deliveryTokenFingerprint" TEXT';
    const absence=[false,false];let arrivals=0,duplicates=0;
    let release!:()=>void;
    const addedByOtherClient=new Promise<void>((resolve)=>{release=resolve;});
    const instrumented=clients.map((db,index)=>({
      $queryRawUnsafe:async(sql:string,...args:unknown[])=>{
        const rows=await db.$queryRawUnsafe<Array<{name:string}>>(sql,...args);
        if(sql==='PRAGMA table_info("AdImpression")')absence[index]=!rows.some(row=>row.name==='deliveryTokenFingerprint');
        return rows;
      },
      $executeRawUnsafe:async(sql:string,...args:unknown[])=>{
        if(sql!==target)return db.$executeRawUnsafe(sql,...args);
        assert.equal(absence[index],true,'each client must observe the target column missing');
        arrivals++;
        if(arrivals===1){
          // Hold the first writer after its absence read until the second has added it.
          await addedByOtherClient;
          try{return await db.$executeRawUnsafe(sql,...args);}
          catch(error){
            assert.ok(error instanceof Prisma.PrismaClientKnownRequestError);
            assert.equal(error.code,'P2010');assert.equal(error.meta?.code,'1');
            assert.equal(error.meta?.message,'duplicate column name: deliveryTokenFingerprint');
            duplicates++;throw error;
          }
        }
        try{return await db.$executeRawUnsafe(sql,...args);}
        finally{release();}
      },
    }as unknown as PrismaClient));
    try{
      await Promise.all(instrumented.map(db=>ensureAdsTables(db)));
      assert.equal(arrivals,2);assert.equal(duplicates,1);
      const columns=await clients[0].$queryRawUnsafe<Array<{name:string}>>('PRAGMA table_info("AdImpression")');
      assert.equal(columns.filter(row=>row.name==='deliveryTokenFingerprint').length,1);
      const clickColumns=await clients[1].$queryRawUnsafe<Array<{name:string}>>('PRAGMA table_info("AdClick")');
      assert.ok(clickColumns.some(row=>row.name==='deliveryTokenFingerprint'),'both callers finish the remaining schema work');
    }finally{
      release();await Promise.all(clients.map(db=>db.$disconnect()));rmSync(directory,{recursive:true,force:true});
    }
  });
});
