// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {PrismaClient} from '@prisma/client';
import {mkdirSync,chmodSync,statSync,statfsSync,existsSync} from 'node:fs';
import {join,dirname,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
/** Consistent private backup before this additive native-schema upgrade.
 * No records leave the existing persistent disk; never replace/delete an old
 * snapshot or fall back to a destructive db push. Capacity errors refuse startup. */
export async function snapshotBeforeNativeUpgrade(db:PrismaClient,database:string):Promise<string|null>{
  if(!isAbsolute(database)||!existsSync(database)||statSync(database).size===0)throw new Error('native_snapshot_existing_database_required');
  const current=await db.$queryRawUnsafe<{name:string}[]>("SELECT name FROM sqlite_master WHERE type='table' AND name='NativeE2EEPrekeyRetirement'");
  if(current.length)return null;
  const folder=join(dirname(database),'native-deployment-backups');mkdirSync(folder,{recursive:true,mode:0o700});chmodSync(folder,0o700);
  const free=statfsSync(folder),wal=database+'-wal',size=statSync(database).size+(existsSync(wal)?statSync(wal).size:0);
  if(free.bavail*free.bsize<size+32*1024*1024)throw new Error('native_snapshot_insufficient_disk');
  const path=join(folder,'before-native-'+Date.now()+'-'+randomUUID()+'.db');
  await db.$executeRawUnsafe('VACUUM INTO ?',path);chmodSync(path,0o600);
  if(statSync(path).size===0)throw new Error('native_snapshot_empty');
  return path;
}
if(require.main===module){
  const url=process.env.DATABASE_URL||'';
  if(!url.startsWith('file:/'))throw new Error('native_snapshot_absolute_sqlite_required');
  const path=fileURLToPath(url),db=new PrismaClient();
  snapshotBeforeNativeUpgrade(db,path).then(value=>console.log(value?'[native] Consistent private pre-upgrade snapshot saved on persistent disk.':'[native] Upgrade already present; snapshot unchanged.'))
    .catch(()=>{console.error('[native] Pre-upgrade snapshot failed; refusing migration.');process.exitCode=1;}).finally(()=>db.$disconnect());
}
