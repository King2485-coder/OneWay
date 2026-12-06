import assert from "node:assert/strict";
import test from "node:test";
import { EmailAlertPushService } from "../src/services/EmailAlertPushService";

function makeService(record: { previewMode: "sender_subject" | "sender" | "generic" | "none"; soundEnabled: boolean }) {
  const sent: Array<{ note: any; tokens: string[] }> = [];
  const tokens = {
    forUser: async () => [{ token: "a".repeat(64), environment: "sandbox" as const, ...record }],
    remove: async () => undefined,
  };
  const service = new EmailAlertPushService(tokens as any);
  (service as any).bundleId = "is.oneway.app";
  (service as any).providers.set("sandbox", {
    send: async (note: any, deviceTokens: string[]) => {
      sent.push({ note, tokens: deviceTokens });
      return { sent: deviceTokens.map((device) => ({ device })), failed: [] };
    },
    shutdown: () => undefined,
  });
  return { service, sent };
}

test("direct message alert is generic even when a legacy preview preference requests content", async () => {
  const { service, sent } = makeService({ previewMode: "sender_subject", soundEnabled: true });
  await service.sendNewMessage({ userId: "recipient", conversationId: "conversation", messageId: "message", sender: "Alex", body: "Hello" });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].note.payload.aps.alert, { title: "OneWay", body: "New message" });
  assert.equal(JSON.stringify(sent[0].note.payload).includes("Alex"), false);
  assert.equal(JSON.stringify(sent[0].note.payload).includes("Hello"), false);
  assert.equal(sent[0].note.payload.aps.sound, "default");
  assert.equal(sent[0].note.payload.aps["thread-id"], "chat:conversation");
  assert.equal(sent[0].note.payload.targetDeepLink, "oneway://messages/conversation/message");
  assert.equal(sent[0].note.payload.eventType, "chat.message.received");
});

test("disabled previews use generic copy and disabled sounds omit APNs sound", async () => {
  const { service, sent } = makeService({ previewMode: "generic", soundEnabled: false });
  await service.sendNewMessage({ userId: "recipient", conversationId: "conversation", messageId: "message", sender: "Alex", body: "Private text" });

  assert.deepEqual(sent[0].note.payload.aps.alert, { title: "OneWay", body: "New message" });
  assert.equal("sound" in sent[0].note.payload.aps, false);
});

test("disabled message notifications do not send an APNs alert", async () => {
  const { service, sent } = makeService({ previewMode: "none", soundEnabled: true });
  await service.sendNewMessage({ userId: "recipient", conversationId: "conversation", messageId: "message", sender: "Alex", body: "Hello" });
  assert.equal(sent.length, 0);
});

test("private sentinel text never appears in direct-message APNs payload", async () => {
  const sentinel = "ONEWAY-PRIVATE-SENTINEL-91c82d";
  const { service, sent } = makeService({ previewMode: "sender_subject", soundEnabled: true });
  await service.sendNewMessage({ userId: "recipient", conversationId: "conversation", messageId: "message", sender: sentinel, body: sentinel });
  assert.equal(JSON.stringify(sent[0].note.payload).includes(sentinel), false);
});

test("test and release device tokens use their matching Apple environment", async () => {
  const deliveries: Array<{ environment: string; tokens: string[] }> = [];
  const service = new EmailAlertPushService({ forUser: async () => [
    { token: "a".repeat(64), environment: "sandbox", previewMode: "generic", soundEnabled: true },
    { token: "b".repeat(64), environment: "production", previewMode: "generic", soundEnabled: true },
  ], remove: async () => undefined } as any);
  (service as any).bundleId = "com.king.OneWay";
  for (const environment of ["sandbox", "production"]) {
    (service as any).providers.set(environment, { send: async (_note: any, tokens: string[]) => {
      deliveries.push({ environment, tokens }); return { sent: tokens.map(device => ({ device })), failed: [] };
    } });
  }
  await service.sendNewMessage({ userId: "recipient", conversationId: "conversation", messageId: "message", sender: "", body: "" });
  assert.deepEqual(deliveries, [ { environment: "sandbox", tokens: ["a".repeat(64)] }, { environment: "production", tokens: ["b".repeat(64)] } ]);
});

test("Chirp invitations use a private generic alert and open the Chirp page", async () => {
  const {service,sent}=makeService({previewMode:"sender_subject",soundEnabled:true});
  await service.sendChirpInvitation({userId:"recipient",requestId:"request"});
  assert.equal(sent.length,1);
  assert.equal(sent[0].note.payload.eventType,"chirp.invitation.received");
  assert.equal(sent[0].note.payload.targetDeepLink,"oneway://chirp/invitations/request");
  assert.deepEqual(sent[0].note.payload.aps.alert,{title:"OneWay",body:"New Chirp invitation. Open OneWay to accept or decline."});
});

test("screenshot privacy alert carries no person, device or message content",async()=>{
 const {service,sent}=makeService({previewMode:"sender_subject",soundEnabled:true});
 await service.sendPrivacyEvent("recipient","event-id");
 assert.equal(sent.length,1);
 assert.deepEqual(sent[0].note.payload.aps.alert,{title:"OneWay Privacy",body:"Screenshot detected in a protected conversation."});
 assert.equal(sent[0].note.payload.eventType,"conversation.privacy.screenshot");
 for(const key of ["actorUserId","sender","deviceId","message","body"])assert.equal(key in sent[0].note.payload,false);
 const disabled=makeService({previewMode:"none",soundEnabled:false});await disabled.service.sendPrivacyEvent("recipient","event-id");assert.equal(disabled.sent.length,0);
});


test("contact requests send an accept-or-decline alert to Contacts without private text", async () => {
  const { service, sent } = makeService({ previewMode: "generic", soundEnabled: true });
  await service.sendContactRequest({ userId: "recipient", requestId: "request" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].note.payload.eventType, "friend.request.received");
  assert.equal(sent[0].note.payload.targetDeepLink, "oneway://contacts/requests/request");
  assert.match(sent[0].note.payload.aps.alert.body, /accept or decline/);
});

test("contact requests honor disabled notification and sound preferences", async () => {
  const disabled = makeService({ previewMode: "none", soundEnabled: true });
  await disabled.service.sendContactRequest({ userId: "recipient", requestId: "request" });
  assert.equal(disabled.sent.length, 0);
  const silent = makeService({ previewMode: "generic", soundEnabled: false });
  await silent.service.sendContactRequest({ userId: "recipient", requestId: "request" });
  assert.equal("sound" in silent.sent[0].note.payload.aps, false);
});


test("recorded Chirps and their invitations carry separate exact destinations and recipient scope", async () => {
 const {service,sent}=makeService({previewMode:"generic",soundEnabled:true});
 await service.sendRecordedChirp({userId:"recipient",chirpId:"clip-1",expiresAtMs:null});
 await service.sendChirpInvitation({userId:"recipient",requestId:"request-1",recordedMedia:true});
 assert.equal(sent[0].note.payload.targetDeepLink,"oneway://chirp/items/clip-1");
 assert.equal(sent[1].note.payload.targetDeepLink,"oneway://chirp/requests/request-1");
 for(const {note} of sent) assert.equal(note.payload.recipientUserId,"recipient");
});


test("older customers keep their supported section links while updated clients receive exact targets", async()=>{
 const {service,sent}=makeService({previewMode:"generic",soundEnabled:true});
 await service.sendNewMessage({userId:"recipient",conversationId:"conversation",messageId:"message",sender:"",body:""});
 await service.sendChirpInvitation({userId:"recipient",requestId:"request"});
 await service.sendContactRequest({userId:"recipient",requestId:"request"});
 assert.deepEqual(sent.map(s=>s.note.payload.deepLink),["oneway://messages","oneway://chirp","oneway://contacts"]);
 for(const {note} of sent) assert.notEqual(note.payload.targetDeepLink,note.payload.deepLink);
});


test("native encrypted delivery supplies a generic wake-up hint without message or key material",async()=>{
  const {service,sent}=makeService({previewMode:"sender_subject",soundEnabled:false});
  await service.sendNewEncryptedMessage({userId:"recipient",conversationId:"conversation",messageId:"message"});
  assert.equal(sent.length,1);
  const note=sent[0].note;
  assert.equal(note.pushType,"alert");assert.equal(note.priority,10);
  assert.deepEqual(note.payload.aps,{"content-available":1,alert:{title:"OneWay",body:"New message"},"thread-id":"chat:conversation"});
  assert.equal(note.payload.nativeProtocol,"OW-NATIVE-OLM-1");
  assert.equal(note.payload.eventType,"chat.message.received");
  assert.equal(note.payload.targetDeepLink,"oneway://messages/conversation/message");
  for(const key of ["body","sender","ciphertext","privateKey","secret","mediaKey"])assert.equal(key in note.payload,false);
});
test("disabled alerts do not gain a silent native push as a side effect",async()=>{
  const {service,sent}=makeService({previewMode:"none",soundEnabled:false});
  await service.sendNewEncryptedMessage({userId:"recipient",conversationId:"conversation",messageId:"message"});
  assert.equal(sent.length,0);
});

test('Wallet alerts contain only generic copy, open Wallet and retain failed delivery for retry',async()=>{
 const {service,sent}=makeService({previewMode:'sender_subject',soundEnabled:false});
 await service.sendWalletAlert('recipient','notice');
 assert.equal(sent.length,1);
 const payload=sent[0].note.payload;
 assert.deepEqual(payload.aps.alert,{title:'OneWay Wallet',body:'Your Wallet has an update. Open OneWay to view it.'});
 assert.equal(payload.targetDeepLink,'oneway://wallet');assert.equal(payload.recipientUserId,'recipient');
 assert.equal('sound' in payload.aps,false);
 for(const key of ['amount','amountMinor','bankId','recipientName','accountNumber','routingNumber','ssn'])assert.equal(key in payload,false);
 const disabled=makeService({previewMode:'none',soundEnabled:true});
 await assert.rejects(disabled.service.sendWalletAlert('recipient','notice'),/wallet_push_not_delivered/);assert.equal(disabled.sent.length,0);
 (service as any).providers.set('sandbox',{send:async()=>({sent:[],failed:[{device:'a'.repeat(64),response:{reason:'Unregistered'}}]})});
 await assert.rejects(service.sendWalletAlert('recipient','notice'),/wallet_push_not_delivered/);
});
