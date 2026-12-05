import {test} from 'node:test';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {PrismaClient} from '@prisma/client';
import {applyNativeE2EEFoundation} from '../src/services/security/NativeE2EEMigration';

// Replay the checked-in migration SQL using the actual Prisma SQLite engine.
// No host-specific sqlite CLI is assumed in the Linux runtime image.
async function applyMigrationSQL(db:PrismaClient,sql:string){
  const statements=sql.replace(/^--.*$/gm,'').replace(/^BEGIN IMMEDIATE;|^COMMIT;/gm,'')
    .split(/;\s*\n(?=\s*(?:CREATE|ALTER|$))/).map(value=>value.trim()).filter(Boolean);
  await db.$transaction(async tx=>{for(const statement of statements)await tx.$executeRawUnsafe(statement);},{maxWait:5000,timeout:30000});
}

for(const mode of ['render-restart','migration-sql'])test('native migration preserves populated legacy records and constraints via '+mode,async()=>{
  const folder=mkdtempSync(join(tmpdir(),'oneway-native-migration-')),dbPath=join(folder,'test.db');
  const url='file:'+dbPath,db=new PrismaClient({datasources:{db:{url}}});
  try {
    // Reconstruct only the immediately preceding schema; never touch a configured
    // database or reuse the developer's .env database URL.
    const current=readFileSync('prisma/schema.prisma','utf8');
    const old=current.replace(/^model NativeE2EE\w+ \{[\s\S]*?^\}\s*/gm,'')
      .replace(/^.*\bnativeE2EEDirectory\b.*\n/gm,'').replace(/^.*\bnativeMediaEndpoints\b.*\n/gm,'').replace(/^.*\bnativeEnvelopes\b.*\n/gm,'').replace(/^.*\bnativeBlobs\b.*\n/gm,'').replace(/^.*\bnativeAttachmentCapability\b.*\n/gm,'').replace(/^.*\bnativePrekeyClaims\b.*\n/gm,'').replace(/^.*\bnativeMediaEpochs\b.*\n/gm,'').replace(/^.*\bnativeControlChannel\b.*\n/gm,'').replace(/^.*\bnativeE2EERequired\b.*\n/gm,'');
    const schema=join(folder,'before.prisma');writeFileSync(schema,old);writeFileSync(dbPath,'');
    const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema',schema],{env:{...process.env,DATABASE_URL:url},encoding:'utf8'});
    assert.equal(setup.status,0,setup.stderr);
    await db.$executeRawUnsafe('INSERT INTO "User" ("id","displayName","updatedAt") VALUES (?,?,?)','alice','Alice',new Date());
    await db.$executeRawUnsafe('INSERT INTO "Conversation" ("id","type","title","expirationMode","allowCopying","privacySettingsVersion","updatedAt") VALUES (?,?,?,?,?,?,?)','chat','direct','Existing chat','after_read',false,7,new Date());
    await db.$executeRawUnsafe('INSERT INTO "ConversationParticipant" ("userId","conversationId") VALUES (?,?)','alice','chat');
    await db.$executeRawUnsafe('INSERT INTO "Message" ("id","conversationId","senderId","ciphertext","updatedAt") VALUES (?,?,?,?,?)','history','chat','alice','existing-server-readable-history',new Date());
    await db.$executeRawUnsafe('INSERT INTO "MessageAttachment" ("id","messageId","url","mimeType") VALUES (?,?,?,?)','attachment','history','opaque-existing-reference','image/png');
    const before=await db.$queryRawUnsafe('SELECT * FROM "Conversation"');
    const history=await db.message.findMany({include:{attachments:true}});
    // A real migration restarts connections. Do the same here so prepared
    // SELECT * metadata from the preceding schema cannot survive the upgrade.
    await db.$disconnect();
    if(mode==='render-restart'){
      await applyNativeE2EEFoundation(db);
      await applyNativeE2EEFoundation(db); // Ordinary container restart must be safe.
    }else{
      await applyMigrationSQL(db,['20261204000000_native_e2ee_foundation','20261205020000_native_attachment_transport','20261205030000_native_attachment_capability','20261205040000_native_directory_history','20261205050000_native_historical_enqueue','20261205060000_native_revocation_reconciliation'].map(name=>readFileSync('prisma/migrations/'+name+'/migration.sql','utf8')).join('\n'));
    }
    const conversation=await db.conversation.findUniqueOrThrow({where:{id:'chat'}});
    assert.equal(conversation.nativeE2EERequired,false);
    const rows=await db.$queryRawUnsafe<any[]>('SELECT * FROM "Conversation"');
    const {nativeE2EERequired,...after}=rows[0];assert.deepEqual([after],before);
    assert.deepEqual(await db.message.findMany({include:{attachments:true}}),history);
    assert.equal(await db.conversationParticipant.count(),1);
    assert.deepEqual(await db.$queryRawUnsafe('PRAGMA foreign_key_check'),[]);
    await db.conversation.update({where:{id:'chat'},data:{nativeE2EERequired:true}});
    await applyNativeE2EEFoundation(db);
    assert.equal((await db.conversation.findUniqueOrThrow({where:{id:'chat'}})).nativeE2EERequired,true);
    await assert.rejects(db.message.create({data:{conversationId:'chat',senderId:'alice',ciphertext:'forbidden-new-plaintext'}}));
    await assert.rejects(db.message.update({where:{id:'history'},data:{ciphertext:'forbidden-plaintext-edit'}}));
    await assert.rejects(db.conversation.update({where:{id:'chat'},data:{nativeE2EERequired:false}}));
    assert.equal(await db.message.count(),1);
    // Existing history may still be deleted/expired without allowing a new
    // readable message to be inserted as a replacement.
    await db.message.update({where:{id:'history'},data:{ciphertext:'removed',deletedAt:new Date()}});
  } finally {await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});


test('a conflicting existing column blocks the migration without creating native tables',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'oneway-native-conflict-')),url='file:'+join(folder,'test.db');
  const db=new PrismaClient({datasources:{db:{url}}});
  try{
    await db.$executeRawUnsafe('CREATE TABLE "Conversation" ("id" TEXT PRIMARY KEY,"nativeE2EERequired" TEXT)');
    await db.$executeRawUnsafe('INSERT INTO "Conversation" VALUES (?,?)','retained','legacy-value');
    await assert.rejects(applyNativeE2EEFoundation(db),/native_migration_column_conflict/);
    assert.deepEqual(await db.$queryRawUnsafe('SELECT * FROM "Conversation"'),[{id:'retained',nativeE2EERequired:'legacy-value'}]);
    assert.deepEqual(await db.$queryRawUnsafe(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'NativeE2EE%'`),[]);
  }finally{await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});

test('a conflicting native definition rolls the entire additive upgrade back',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'oneway-native-rollback-')),url='file:'+join(folder,'test.db');
  const db=new PrismaClient({datasources:{db:{url}}});
  try{
    await db.$executeRawUnsafe('CREATE TABLE "User" ("id" TEXT PRIMARY KEY)');
    await db.$executeRawUnsafe('CREATE TABLE "Conversation" ("id" TEXT PRIMARY KEY)');
    await db.$executeRawUnsafe('CREATE TABLE "Message" ("id" TEXT PRIMARY KEY,"conversationId" TEXT,"ciphertext" TEXT,"deletedAt" DATETIME)');
    await db.$executeRawUnsafe('INSERT INTO "Conversation" VALUES (?)','retained');
    // A partial or different installation must not silently lose its constraints.
    await db.$executeRawUnsafe('CREATE TABLE "NativeE2EEDevice" ("id" TEXT PRIMARY KEY)');
    await assert.rejects(applyNativeE2EEFoundation(db),/native_migration_definition_conflict/);
    const columns=await db.$queryRawUnsafe<{name:string}[]>('PRAGMA table_info("Conversation")');
    assert.deepEqual(columns.map(c=>c.name),['id']);
    assert.deepEqual(await db.$queryRawUnsafe('SELECT * FROM "Conversation"'),[{id:'retained'}]);
    assert.deepEqual(await db.$queryRawUnsafe(`SELECT name FROM sqlite_master WHERE type='table' AND name='NativeE2EEDirectory'`),[]);
  }finally{await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});

for(const mode of ['render-restart','migration-sql'])test('attachment upgrade preserves populated native ciphertext and is repeatable via '+mode,async()=>{
  const folder=mkdtempSync(join(tmpdir(),'oneway-native-blob-upgrade-')),path=join(folder,'test.db'),url='file:'+path;
  const db=new PrismaClient({datasources:{db:{url}}});
  try{
    const current=readFileSync('prisma/schema.prisma','utf8');
    const previous=current.replace(/^model NativeE2EEMediaEndpoint \{[\s\S]*?^\}\s*/gm,'').replace(/^.*\bnativeMediaEndpoints\b.*\n/gm,'').replace(/^model NativeE2EEEnvelopeRevocation \{[\s\S]*?^\}\s*/gm,'').replace(/^.*\bdeliveryRevocation\b.*\n/gm,'').replace(/^model NativeE2EEHistoryCapability \{[\s\S]*?^\}\s*/gm,'').replace(/^.*\bnativeHistoryCapability\b.*\n/gm,'').replace(/^model NativeE2EEDirectoryRevision \{[\s\S]*?^\}\s*/gm,'').replace(/^.*\brevisionHistory\b.*\n/gm,'').replace(/^model NativeE2EEDeviceCapability \{[\s\S]*?^\}\s*/gm,'').replace(/^model NativeE2EEBlob \{[\s\S]*?^\}\s*/gm,'').replace(/^.*\bnativeBlobs\b.*\n/gm,'').replace(/^.*\bnativeAttachmentCapability\b.*\n/gm,'').replace(/^.*@@index\(\[senderDeviceId, messageId, acknowledgedAt\]\).*\n/gm,'');
    const schema=join(folder,'before.prisma');writeFileSync(schema,previous);writeFileSync(path,'');
    const setup=spawnSync(process.execPath,[resolve('node_modules/prisma/build/index.js'),'db','push','--skip-generate','--schema',schema],{env:{...process.env,DATABASE_URL:url},encoding:'utf8'});assert.equal(setup.status,0,setup.stderr);
    const sender=randomUUID(),recipient=randomUUID();
    for(const [owner,device] of [['alice',sender],['bob',recipient]]){
      await db.user.create({data:{id:owner,displayName:owner}});
      await db.nativeE2EEDirectory.create({data:{userId:owner,rootKey:randomBytes(32),revision:1,digest:randomBytes(32),payload:Buffer.from('opaque-directory-fixture'),signature:randomBytes(64)}});
      await db.nativeE2EEDevice.create({data:{id:device,userId:owner,curveKey:randomBytes(32),signingKey:randomBytes(32),revision:1}});
    }
    const conversation=await db.conversation.create({data:{type:'direct',nativeE2EERequired:true,expirationMode:'after_read',expirationDurationSeconds:60,privacySettingsVersion:7,allowCopying:false,participants:{create:[{userId:'alice'},{userId:'bob'}]}}});
    const message=randomUUID(),wire=Buffer.from('opaque-existing-native-ciphertext-fixture');
    const old=await db.nativeE2EEEnvelope.create({data:{recipientDeviceId:recipient,messageId:message,senderDeviceId:sender,replayId:randomUUID(),conversationId:conversation.id,senderRevision:1,recipientRevision:1,wire,wireDigest:createHash('sha256').update(wire).digest()}});
    await db.$disconnect();
    if(mode==='render-restart')await applyNativeE2EEFoundation(db);
    else await applyMigrationSQL(db,['20261205020000_native_attachment_transport','20261205030000_native_attachment_capability','20261205040000_native_directory_history','20261205050000_native_historical_enqueue','20261205060000_native_revocation_reconciliation'].map(name=>readFileSync('prisma/migrations/'+name+'/migration.sql','utf8')).join('\n'));
    assert.deepEqual(await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:recipient,messageId:message}}}),old);
    const cipher=randomBytes(128),blob=await db.nativeE2EEBlob.create({data:{id:randomUUID(),senderDeviceId:sender,conversationId:conversation.id,messageId:message,byteCount:cipher.length,storedBytes:cipher.length,wireDigest:createHash('sha256').update(cipher).digest(),ciphertext:cipher}});
    await applyNativeE2EEFoundation(db);await applyNativeE2EEFoundation(db);
    assert.deepEqual(await db.nativeE2EEBlob.findUniqueOrThrow({where:{id:blob.id}}),blob);
    assert.deepEqual(await db.nativeE2EEEnvelope.findUniqueOrThrow({where:{recipientDeviceId_messageId:{recipientDeviceId:recipient,messageId:message}}}),old);
    assert.equal((await db.conversation.findUniqueOrThrow({where:{id:conversation.id}})).privacySettingsVersion,7);
    assert.equal((await db.conversation.findUniqueOrThrow({where:{id:conversation.id}})).nativeE2EERequired,true);
    assert.deepEqual(await db.$queryRawUnsafe('PRAGMA foreign_key_check'),[]);
  }finally{await db.$disconnect();rmSync(folder,{recursive:true,force:true});}
});
