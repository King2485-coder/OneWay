// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { DwollaWalletClient, DwollaWalletError, assertDwollaTransferMatches, verifyDwollaWebhookSignature,
  type DwollaWalletClientConfig, type DwollaTransferIntent } from '../src/services/wallet/DwollaWalletClient';

// Every HTTP request is injected. No provider credentials or real network calls.
const account = randomUUID(), customer = randomUUID(), source = randomUUID(), destination = randomUUID(), transferId = randomUUID();
const sandbox = 'https://api-sandbox.dwolla.com';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const code = (expected: string, ambiguous?: boolean) => (error: unknown) => error instanceof DwollaWalletError && error.code === expected && (ambiguous === undefined || error.ambiguousMutation === ambiguous);
const intent = (extra: Partial<DwollaTransferIntent> = {}): DwollaTransferIntent => ({ environment: 'sandbox', accountId: account,
  sourceFundingSourceId: source, destinationFundingSourceId: destination, amountCents: 999, currency: 'USD', idempotencyKey: randomUUID(), correlationId: randomUUID(), ...extra });
type Call = { url: URL; init: RequestInit };
function fixture(extra: Partial<DwollaWalletClientConfig> = {}, handle?: (call: Call) => Promise<Response> | Response | undefined) {
  const calls: Call[] = []; let issued = 0, now = 1_800_000_000_000;
  const fetcher: typeof fetch = async (input, init) => {
    const call = { url: new URL(String(input)), init: init ?? {} }; calls.push(call);
    assert.equal(call.url.origin, extra.environment === 'production' ? 'https://api.dwolla.com' : sandbox);
    assert.equal(call.init.redirect, 'error'); assert.ok(call.init.signal);
    assert.equal(new Headers(call.init.headers).get('Accept'), call.url.pathname==='/token'?'application/json':'application/vnd.dwolla.v1.hal+json');
    const override = await handle?.(call); if (override !== undefined) return override;
    const origin = call.url.origin;
    if (call.url.pathname === '/token') {
      assert.equal(call.init.method, 'POST'); assert.equal(call.init.body, 'grant_type=client_credentials');
      assert.equal(new Headers(call.init.headers).get('Authorization'), 'Basic ' + Buffer.from('fixture-client:fixture-secret-private').toString('base64'));
      return json({ access_token: 'fixture-token-' + (++issued), token_type: 'Bearer', expires_in: 3599 });
    }
    assert.match(new Headers(call.init.headers).get('Authorization') ?? '', /^Bearer fixture-token-/);
    if (call.url.pathname === '/') return json({ _links: { account: { href: `${origin}/accounts/${account}` } } });
    if (call.url.pathname === `/customers/${customer}`) return json({ id: customer, type: 'personal', status: 'verified' });
    if (call.url.pathname === `/customers/${customer}/funding-sources`) {
      assert.equal(call.url.search, '?removed=false');
      return json({ total: 1, _embedded: { 'funding-sources': [{ id: source, type: 'bank', status: 'verified', name: 'Fictional checking', removed: false }] } });
    }
    if (call.url.pathname === `/funding-sources/${source}`) return json({ id: source, type: 'bank', status: 'verified', name: 'Fictional checking', removed: false });
    if (call.url.pathname === `/funding-sources/${source}/balance`) return json({ balance: { value: '12.34', currency: 'USD' }, total: { value: '12.34', currency: 'USD' }, lastUpdated: '2026-12-05T00:00:00.000Z' });
    if (call.url.pathname === '/transfers' && call.init.method === 'POST') return new Response(null, { status: 201, headers: { Location: `${origin}/transfers/${transferId}` } });
    throw new Error('Unexpected fake URL');
  };
  const client = new DwollaWalletClient({ environment: 'sandbox', accountId: account, clientId: 'fixture-client', clientSecret: 'fixture-secret-private',
    fetch: fetcher, clock: () => now, ...extra });
  return { client, calls, advance: (ms: number) => { now += ms; } };
}

test('OAuth bearer token type is case-insensitive without enabling transfer execution', async () => {
  for (const token_type of ['Bearer', 'bearer', 'bEaReR']) {
    const f = fixture({}, call => call.url.pathname === '/token' ? json({ access_token: 'fixture-token-case-check', token_type, expires_in: 3599 }) : undefined);
    assert.deepEqual(await f.client.verifyAccountBinding(), { environment: 'sandbox', accountId: account });
    assert.deepEqual(f.calls.map(call => call.url.pathname), ['/token', '/']);
    await assert.rejects(f.client.createTransfer(intent()), code('dwolla_execution_disabled'));
    assert.equal(f.calls.length, 2, 'A token response does not grant transfer execution.');
  }
});

test('identity and bank setup writes cannot reach production or an unadmitted sandbox',async()=>{
 const personal={firstName:'Fictional',lastName:'Tester',email:'test@synthetic.invalid',dateOfBirth:'1990-01-01',address1:'1 Fictional Road',city:'Phoenix',state:'AZ',postalCode:'85001',ssn:'1111',correlationId:randomUUID()};
 for(const config of [{},{environment:'production' as const,allowSandboxMutations:true}]){
  const f=fixture(config),operationId=randomUUID();
  for(const work of [()=>f.client.createPersonalCustomer(personal,operationId),()=>f.client.createBankAccount(customer,{routingNumber:'222371863',accountNumber:'123456789',bankAccountType:'checking',name:'Fixture'},operationId),()=>f.client.initiateBankVerification(source,operationId),()=>f.client.verifyBankAmounts(source,[1,2],operationId),()=>f.client.removeBankAccount(source,operationId),()=>f.client.updatePersonalCustomer(customer,personal,operationId),()=>f.client.startIdentityQuestions(customer,operationId),()=>f.client.answerIdentityQuestions(customer,[1,2,3,4].map(n=>({questionId:String(n),answerId:'a'})),operationId),()=>f.client.uploadIdentityDocument(customer,Buffer.from('%PDF-fixture'),'application/pdf','passport',operationId)])await assert.rejects(work(),code('dwolla_setup_disabled'));
  assert.equal(f.calls.length,0);
 }
});

test('sandbox setup posts use bounded owned resource paths and exact documented micro-deposit bodies',async()=>{
 const f=fixture({allowSandboxMutations:true},call=>{
  if(call.init.method!=='POST'||call.url.pathname==='/token')return;
  assert.match(new Headers(call.init.headers).get('Idempotency-Key')??'',/^[a-f0-9-]{36}$/);
  if(call.url.pathname==='/customers')return new Response(null,{status:201,headers:{Location:sandbox+'/customers/'+customer}});
  if(call.url.pathname===`/customers/${customer}/funding-sources`)return new Response(null,{status:201,headers:{Location:sandbox+'/funding-sources/'+source}});
  if(call.url.pathname===`/funding-sources/${source}/micro-deposits`){
   if(call.init.body===undefined)return new Response(null,{status:201});
   assert.deepEqual(JSON.parse(String(call.init.body)),{amount1:{value:'0.01',currency:'USD'},amount2:{value:'0.02',currency:'USD'}});
   return new Response(null,{status:200});
  }
  if(call.url.pathname===`/funding-sources/${source}`){assert.deepEqual(JSON.parse(String(call.init.body)),{removed:true});return new Response(null,{status:200});}
 });
 assert.equal(await f.client.createPersonalCustomer({firstName:'Fictional',lastName:'Tester',email:'test@synthetic.invalid',dateOfBirth:'1990-01-01',address1:'1 Fictional Road',city:'Phoenix',state:'AZ',postalCode:'85001',ssn:'1111',correlationId:randomUUID()},randomUUID()),customer);
 assert.equal(await f.client.createBankAccount(customer,{routingNumber:'222371863',accountNumber:'123456789',bankAccountType:'checking',name:'Fixture'},randomUUID()),source);
 await f.client.initiateBankVerification(source,randomUUID());await f.client.verifyBankAmounts(source,[1,2],randomUUID());await f.client.removeBankAccount(source,randomUUID());
 assert.equal(f.calls.some(c=>c.url.pathname==='/transfers'),false);
});

test('unsupported and non-string OAuth token types fail before account or financial reads', async () => {
  for (const token_type of [undefined, null, 1, true, {}, ['Bearer'], 'Basic', '', 'Bearer ', ' Bearer', 'Bearer\n']) {
    const f = fixture({}, call => call.url.pathname === '/token' ? json({ access_token: 'fixture-token-case-check', token_type, expires_in: 3599 }) : undefined);
    await assert.rejects(f.client.verifyAccountBinding(), code('dwolla_invalid_token'));
    assert.deepEqual(f.calls.map(call => call.url.pathname), ['/token']);
  }
});

test('OAuth and account binding are single-flight cached and renewed before expiration', async () => {
  const f = fixture();
  const results = await Promise.all([f.client.getCustomer(customer), f.client.getFundingSource(source), f.client.getFundingSourceBalance(source)]);
  assert.equal(results[0].id, customer); assert.equal(results[1].id, source); assert.equal(results[2].balanceCents, 1234);
  assert.equal(f.calls.filter(call => call.url.pathname === '/token').length, 1);
  assert.equal(f.calls.filter(call => call.url.pathname === '/').length, 1);
  f.advance(3_600_000); await f.client.getCustomer(customer);
  assert.equal(f.calls.filter(call => call.url.pathname === '/token').length, 2);
  assert.equal(f.calls.filter(call => call.url.pathname === '/').length, 2);
  assert.doesNotMatch(JSON.stringify(f.client), /fixture-client|fixture-secret|fixture-token/);
  assert.deepEqual(await f.client.verifyAccountBinding(), { environment: 'sandbox', accountId: account });
});

test('production mutations and default sandbox mutations refuse before any HTTP even when flags say enabled', async () => {
  const previous = process.env.ONEWAY_DWOLLA_EXECUTION_ENABLED; process.env.ONEWAY_DWOLLA_EXECUTION_ENABLED = 'true';
  try {
    for (const environment of ['sandbox', 'production'] as const) {
      const f = fixture({ environment, allowSandboxMutations: environment === 'production' });
      await assert.rejects(f.client.createTransfer(intent({ environment })), code('dwolla_execution_disabled'));
      assert.equal(f.calls.length, 0);
    }
    const production = fixture({ environment: 'production' });
    assert.equal((await production.client.getCustomer(customer)).id, customer);
    assert.ok(production.calls.every(call => call.url.origin === 'https://api.dwolla.com'));
  } finally { if (previous === undefined) delete process.env.ONEWAY_DWOLLA_EXECUTION_ENABLED; else process.env.ONEWAY_DWOLLA_EXECUTION_ENABLED = previous; }
});

test('environment/account mismatches, untrusted identifiers and wrong root links fail closed', async () => {
  const f = fixture({ allowSandboxMutations: true });
  for (const changed of [{ environment: 'production' }, { accountId: randomUUID() }] as Array<Partial<DwollaTransferIntent>>) await assert.rejects(f.client.createTransfer(intent(changed)), code('dwolla_binding_mismatch'));
  await assert.rejects(f.client.getCustomer('https://evil.test/customer'), code('dwolla_invalid_identifier')); assert.equal(f.calls.length, 0);
  for (const root of [`${sandbox}/accounts/${randomUUID()}`, `https://api.dwolla.com/accounts/${account}`, `https://evil.test/accounts/${account}`]) {
    const bad = fixture({}, call => call.url.pathname === '/' ? json({ _links: { account: { href: root } } }) : undefined);
    await assert.rejects(bad.client.getCustomer(customer), (error: unknown) => error instanceof DwollaWalletError);
    assert.equal(bad.calls.length, 2, 'The account binding must be proved before requesting any user resource.');
  }
});

test('funding-source membership comes from a complete customer list, not arbitrary HAL links', async () => {
  const f = fixture(); assert.equal((await f.client.assertFundingSourceBelongsToCustomer(source, customer)).customerId, customer);
  await assert.rejects(f.client.assertFundingSourceBelongsToCustomer(destination, customer), code('dwolla_funding_source_not_owned'));
  for (const body of [{ total: 2, _embedded: { 'funding-sources': [] } }, { total: 0, _embedded: { 'funding-sources': [] }, _links: { next: { href: 'https://evil.test/' } } }]) {
    const bad = fixture({}, call => call.url.pathname.endsWith('/funding-sources') ? json(body) : undefined);
    await assert.rejects(bad.client.listFundingSources(customer), code('dwolla_incomplete_funding_sources'));
    assert.ok(bad.calls.every(call => call.url.origin === sandbox));
  }
  const removed = fixture({}, call => call.url.pathname.endsWith('/funding-sources') ? json({ total: 1, _embedded: { 'funding-sources': [{ id: source, type: 'bank', status: 'verified', name: 'Removed', removed: true }] } }) : undefined);
  await assert.rejects(removed.client.assertFundingSourceBelongsToCustomer(source, customer), code('dwolla_funding_source_not_owned'));
});

test('sandbox creation uses exact cents, stable caller UUIDs and validates the 201 Location', async () => {
  const f = fixture({ allowSandboxMutations: true }), input = intent();
  const created = await f.client.createTransfer(input); assert.equal(created.id, transferId);
  const post = f.calls.find(call => call.url.pathname === '/transfers')!;
  assert.equal(new Headers(post.init.headers).get('Idempotency-Key'), input.idempotencyKey);
  const body = JSON.parse(String(post.init.body)); assert.deepEqual(body.amount, { currency: 'USD', value: '9.99' });
  assert.equal(body.correlationId, input.correlationId); assert.equal(body._links.source.href, `${sandbox}/funding-sources/${source}`);
  assert.equal(body._links.destination.href, `${sandbox}/funding-sources/${destination}`); assert.equal(body.fees, undefined);
  for (const location of [`https://api.dwolla.com/transfers/${transferId}`, `https://evil.test/transfers/${transferId}`, `/transfers/${transferId}`,
    `${sandbox}/customers/${transferId}`, `${sandbox}/transfers/${transferId}?secret=x`, `${sandbox}/transfers/${transferId}/extra`, `${sandbox}/transfers/not-a-uuid`]) {
    const bad = fixture({ allowSandboxMutations: true }, call => call.url.pathname === '/transfers' ? new Response(null, { status: 201, headers: { Location: location } }) : undefined);
    await assert.rejects(bad.client.createTransfer(input), code('dwolla_invalid_creation_response', true));
    assert.equal(bad.calls.filter(call => call.url.pathname === '/transfers').length, 1);
  }
});

test('invalid amount/currency/source/correlation/key input never reaches a provider', async () => {
  const f = fixture({ allowSandboxMutations: true });
  for (const changed of [{ amountCents: 1.1 }, { amountCents: 0 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 }, { currency: 'EUR' },
    { destinationFundingSourceId: source }, { correlationId: 'unstable' }, { idempotencyKey: 'untrusted-key' }]) {
    await assert.rejects(f.client.createTransfer(intent(changed as any)), (error: unknown) => error instanceof DwollaWalletError);
  }
  assert.equal(f.calls.length, 0);
});

test('an ambiguous POST is never automatically retried and does not expose upstream error text', async () => {
  for (const outcome of ['network', 'server', 'processing', 'wrong-status']) {
    const f = fixture({ allowSandboxMutations: true }, call => {
      if (call.url.pathname !== '/transfers') return undefined;
      if (outcome === 'network') throw new Error('secret bank account details');
      return json({ message: 'secret bank account details' }, outcome === 'server' ? 500 : outcome === 'processing' ? 409 : 202);
    });
    await assert.rejects(f.client.createTransfer(intent()), (error: unknown) => error instanceof DwollaWalletError && error.ambiguousMutation && !String(error).includes('secret bank'));
    assert.equal(f.calls.filter(call => call.url.pathname === '/transfers').length, 1);
  }
});

test('timeouts abort a hung mutation and response bodies are bounded even without Content-Length', async () => {
  let signal: AbortSignal | null | undefined;
  const timeout = fixture({ allowSandboxMutations: true, timeoutMs: 10 }, call => {
    if (call.url.pathname !== '/transfers') return undefined;
    signal = call.init.signal; return new Promise<Response>(() => {});
  });
  await assert.rejects(timeout.client.createTransfer(intent()), code('dwolla_timeout', true)); assert.equal(signal?.aborted, true);
  assert.equal(timeout.calls.filter(call => call.url.pathname === '/transfers').length, 1);
  for (const advertised of [false, true]) {
    const large = fixture({}, call => call.url.pathname.startsWith('/customers/') ? new Response('x'.repeat(1024 * 1024 + 1), { status: 200, headers: advertised ? { 'Content-Length': String(1024 * 1024 + 1) } : {} }) : undefined);
    await assert.rejects(large.client.getCustomer(customer), code('dwolla_response_too_large'));
  }
});

test('resource/self links, non-USD/unsafe decimal values, and malformed tokens are refused', async () => {
  const wrongResource = fixture({}, call => call.url.pathname.startsWith('/customers/') ? json({ id: randomUUID(), type: 'personal', status: 'verified' }) : undefined);
  await assert.rejects(wrongResource.client.getCustomer(customer), code('dwolla_resource_mismatch'));
  const wrongLink = fixture({}, call => call.url.pathname.startsWith('/customers/') ? json({ id: customer, type: 'personal', status: 'verified', _links: { self: { href: `https://evil.test/customers/${customer}` } } }) : undefined);
  await assert.rejects(wrongLink.client.getCustomer(customer), code('dwolla_invalid_resource_link'));
  for (const money of [{ currency: 'EUR', value: '1.00' }, { currency: 'USD', value: '1.001' }, { currency: 'USD', value: '90071992547409.92' }, { currency: 'USD', value: '1e5' }]) {
    const bad = fixture({}, call => call.url.pathname.endsWith('/balance') ? json({ balance: money, lastUpdated: '2026-12-05T00:00:00Z' }) : undefined);
    await assert.rejects(bad.client.getFundingSourceBalance(source), (error: unknown) => error instanceof DwollaWalletError);
  }
  const token = fixture({}, call => call.url.pathname === '/token' ? json({ access_token: 'private', token_type: 'Bearer', expires_in: Infinity }) : undefined);
  await assert.rejects(token.client.getCustomer(customer), code('dwolla_invalid_token'));
});

test('transfer matching requires exact environment/account/amount/currency/both sources/correlation proof', async () => {
  const input = intent();
  const payload = { id: transferId, status: 'pending', amount: { value: '9.99', currency: 'USD' }, correlationId: input.correlationId,
    _links: { self: { href: `${sandbox}/transfers/${transferId}` }, source: { href: `${sandbox}/funding-sources/${source}` }, destination: { href: `${sandbox}/funding-sources/${destination}` } } };
  const f = fixture({}, call => call.url.pathname.startsWith('/transfers/') ? json(payload) : undefined);
  const transfer = await f.client.getTransfer(transferId); assertDwollaTransferMatches(transfer, input);
  for (const changed of [{ environment: 'production' }, { accountId: randomUUID() }, { amountCents: 998 }, { currency: 'EUR' },
    { sourceFundingSourceId: destination }, { destinationFundingSourceId: source }, { correlationId: randomUUID() }]) {
    assert.throws(() => assertDwollaTransferMatches({ ...transfer, ...changed } as any, input), code('dwolla_transfer_mismatch'));
  }
  const customerOnly = fixture({}, call => call.url.pathname.startsWith('/transfers/') ? json({ ...payload, _links: { source: { href: `${sandbox}/customers/${customer}` }, destination: { href: `${sandbox}/customers/${randomUUID()}` } } }) : undefined);
  const unproven = await customerOnly.client.getTransfer(transferId); assert.equal(unproven.sourceFundingSourceId, null);
  assert.equal(unproven.sourceCustomerId, customer);
  assert.throws(() => assertDwollaTransferMatches(unproven, input), code('dwolla_transfer_mismatch'));
});

test('raw webhook HMAC uses exact bytes, constant-length hex and a sufficiently strong server secret', () => {
  const raw = Buffer.from('{"id":"fixture","name":"✓"}\n'), secret = 'fixture-secret-with-at-least-32-bytes';
  const signature = createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyDwollaWebhookSignature(raw, signature, secret), true);
  assert.equal(verifyDwollaWebhookSignature(raw, signature.toUpperCase(), secret), true);
  for (const bad of [undefined, '', signature.slice(1), 'x'.repeat(64), signature + '00', 'sha256=' + signature]) assert.equal(verifyDwollaWebhookSignature(raw, bad, secret), false);
  assert.equal(verifyDwollaWebhookSignature(Buffer.from(raw.toString().trim()), signature, secret), false);
  assert.equal(verifyDwollaWebhookSignature(raw, signature, 'short'), false);
  assert.equal(verifyDwollaWebhookSignature(Buffer.alloc(1024 * 1024 + 1), signature, secret), false);
});


test('expired authorization clears cached tokens for a later explicit read, without replaying the failed call', async () => {
  for (const path of ['/', `/customers/${customer}`]) {
    let denied = false;
    const f = fixture({}, call => { if (call.url.pathname === path && !denied) { denied = true; return json({ message: 'private upstream' }, 401); } return undefined; });
    await assert.rejects(f.client.getCustomer(customer), code('dwolla_authorization_failed'));
    assert.equal(f.calls.filter(call => call.url.pathname === '/token').length, 1);
    assert.equal((await f.client.getCustomer(customer)).id, customer);
    assert.equal(f.calls.filter(call => call.url.pathname === '/token').length, 2);
  }
});

test('provider redirects are never followed and account/environment binding cannot be reassigned', async () => {
  const f = fixture({}, call => call.url.pathname.startsWith('/customers/') ? new Response(null, { status: 302, headers: { Location: 'https://evil.test/private' } }) : undefined);
  await assert.rejects(f.client.getCustomer(customer), code('dwolla_provider_rejected'));
  assert.ok(f.calls.every(call => call.url.origin === sandbox));
  assert.equal(Reflect.set(f.client, 'environment', 'production'), false);
  assert.equal(Reflect.set(f.client, 'accountId', randomUUID()), false);
  assert.equal(f.client.environment, 'sandbox'); assert.equal(f.client.accountId, account);
});


test('an older in-flight unauthorized read cannot evict a freshly renewed token', async () => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), began = new Promise<void>(resolve => { started = resolve; });
  const f = fixture({}, call => {
    if (call.url.pathname === `/customers/${customer}` && new Headers(call.init.headers).get('Authorization') === 'Bearer fixture-token-1') {
      started(); return gate.then(() => json({}, 401));
    }
    return undefined;
  });
  await f.client.getFundingSource(source);
  const oldRead = f.client.getCustomer(customer); await began;
  f.advance(3_600_000); await f.client.getFundingSource(source);
  release(); await assert.rejects(oldRead, code('dwolla_authorization_failed'));
  assert.equal((await f.client.getCustomer(customer)).id, customer);
  assert.equal(f.calls.filter(call => call.url.pathname === '/token').length, 2);
});


test('sandbox identity questions and documents follow scoped protocol without retaining or executing funds',async()=>{
 const session=randomUUID(),document=randomUUID(),questions=[1,2,3,4].map(n=>({id:String(n),text:'Fictional question '+n,answers:[{id:'a',text:'Option A'},{id:'b',text:'Option B'}]}));
 const answers=questions.map(q=>({questionId:q.id,answerId:'a'}));
 const f=fixture({allowSandboxMutations:true},async call=>{
  if(call.url.pathname===`/customers/${customer}/kba`){assert.equal(call.init.body,undefined);return new Response(null,{status:201,headers:{Location:sandbox+'/kba/'+session}});}
  if(call.url.pathname===`/kba/${session}`){if(call.init.method==='GET')return json({id:session,questions});assert.deepEqual(JSON.parse(String(call.init.body)),{answers});return new Response(null,{status:200});}
  if(call.url.pathname===`/customers/${customer}/documents`){assert.ok(call.init.body instanceof FormData);const form=call.init.body as FormData;assert.equal(form.get('documentType'),'passport');const file=form.get('file') as File;assert.equal(file.type,'application/pdf');assert.equal(await file.text(),'%PDF-fictional');return new Response(null,{status:201,headers:{Location:sandbox+'/documents/'+document}});}
 });
 assert.equal(await f.client.startIdentityQuestions(customer,randomUUID()),session);
 assert.deepEqual(await f.client.getIdentityQuestions(session),questions);
 await f.client.answerIdentityQuestions(session,answers,randomUUID());
 assert.equal(await f.client.uploadIdentityDocument(customer,Buffer.from('%PDF-fictional'),'application/pdf','passport',randomUUID()),document);
 assert.equal(f.calls.filter(c=>c.url.pathname==='/transfers').length,0);
});

test('successful setup responses with missing or foreign locations remain ambiguous and cannot invite blind retries',async()=>{
 for(const location of [undefined,'https://evil.test/customers/'+customer]){
  const f=fixture({allowSandboxMutations:true},call=>call.url.pathname===`/customers/${customer}/kba`?new Response(null,{status:201,headers:location?{Location:location}:{}}):undefined);
  await assert.rejects(f.client.startIdentityQuestions(customer,randomUUID()),code('dwolla_invalid_creation_response',true));
  assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('/kba')).length,1);
 }
});


test('micro-deposit initiation accepts documented 200/201 only and never repeats rejected or ambiguous writes',async()=>{
 for(const status of [200,201,202,400,403,503]){
  const f=fixture({allowSandboxMutations:true},call=>call.url.pathname===`/funding-sources/${source}/micro-deposits`?new Response(null,{status}):undefined);
  const operation=randomUUID();
  if(status===200||status===201)await f.client.initiateBankVerification(source,operation);
  else await assert.rejects(f.client.initiateBankVerification(source,operation),error=>error instanceof DwollaWalletError&&error.upstreamStatus===status&&
   error.code===(status===202?'dwolla_invalid_creation_response':status===403?'dwolla_authorization_failed':'dwolla_provider_rejected')&&
   error.ambiguousMutation===(status===202||status===503));
  const writes=f.calls.filter(call=>call.url.pathname.endsWith('/micro-deposits'));
  assert.equal(writes.length,1,'Neither definite rejection nor ambiguous result permits a second mutation');
  assert.equal(writes[0].init.method,'POST');assert.equal(writes[0].init.body,undefined);
  assert.equal(new Headers(writes[0].init.headers).get('Idempotency-Key'),operation);
 }
});


test('OAuth negotiates JSON while bound resource reads remain HAL and credentials stay unchanged after401',async()=>{
 const successful=fixture();await successful.client.getCustomer(customer);
 assert.equal(new Headers(successful.calls[0].init.headers).get('Accept'),'application/json');
 assert.ok(successful.calls.slice(1).every(call=>new Headers(call.init.headers).get('Accept')==='application/vnd.dwolla.v1.hal+json'));
 const rejected=fixture({},call=>call.url.pathname==='/token'?json({code:'InvalidCredentials',message:'private upstream prose'},401):undefined);
 await assert.rejects(rejected.client.verifyAccountBinding(),code('dwolla_authorization_failed',false));
 assert.deepEqual(rejected.calls.map(call=>call.url.pathname),['/token'],'401 must not cause automatic credential fallback or repeated POST');
 await assert.rejects(rejected.client.verifyAccountBinding(),code('dwolla_authorization_failed',false));
 assert.equal(rejected.calls.length,2,'Only a separate explicit caller attempt issues another request');
 const expected='Basic '+Buffer.from('fixture-client:fixture-secret-private').toString('base64');
 assert.ok(rejected.calls.every(call=>new Headers(call.init.headers).get('Authorization')===expected));
});


test('customer funding-source response may omit total while exact owner membership remains required',async()=>{
 const balance=randomUUID(),entries=[{id:source,type:'bank',status:'unverified',name:'OneWay sandbox bank',removed:false,_links:{self:{href:`${sandbox}/funding-sources/${source}`}}},
  {id:balance,type:'balance',status:'verified',name:'Balance',removed:false,_links:{self:{href:`${sandbox}/funding-sources/${balance}`}}}];
 const response={_links:{self:{href:`${sandbox}/customers/${customer}/funding-sources`},customer:{href:`${sandbox}/customers/${customer}`}},_embedded:{'funding-sources':entries}};
 const f=fixture({},call=>call.url.pathname===`/customers/${customer}/funding-sources`?json(response):undefined);
 const bank=await f.client.assertFundingSourceBelongsToCustomer(source,customer);assert.equal(bank.customerId,customer);assert.equal(bank.id,source);
 assert.deepEqual((await f.client.listFundingSources(customer)).map(item=>item.id),[source,balance]);
 await assert.rejects(f.client.assertFundingSourceBelongsToCustomer(destination,customer),code('dwolla_funding_source_not_owned'));
 assert.ok(f.calls.filter(call=>call.url.pathname.endsWith('/funding-sources')).every(call=>call.url.pathname===`/customers/${customer}/funding-sources`&&call.url.search==='?removed=false'));
});

test('optional funding-source totals never permit malformed totals, pagination, excessive lists, duplicates or foreign resource proof',async()=>{
 const entry={id:source,type:'bank',status:'verified',name:'Fixture bank',removed:false};
 for(const total of [null,'1',-1,1.5,2,Number.MAX_SAFE_INTEGER+1]){
  const f=fixture({},call=>call.url.pathname.endsWith('/funding-sources')?json({total,_embedded:{'funding-sources':[entry]}}):undefined);
  await assert.rejects(f.client.listFundingSources(customer),code('dwolla_incomplete_funding_sources'));
 }
 for(const body of [{_embedded:{'funding-sources':[entry]},_links:{next:{href:`${sandbox}/customers/${customer}/funding-sources?offset=1`}}},
  {_embedded:{'funding-sources':[entry]},_links:{next:{}}},
  {_embedded:{'funding-sources':Array.from({length:201},()=>({...entry,id:randomUUID()}))}}]){
  const f=fixture({},call=>call.url.pathname.endsWith('/funding-sources')?json(body):undefined);
  await assert.rejects(f.client.listFundingSources(customer),code('dwolla_incomplete_funding_sources'));
 }
 for(const entries of [[entry,entry],[{...entry,_links:{self:{href:`https://evil.test/funding-sources/${source}`}}}]]){
  const f=fixture({},call=>call.url.pathname.endsWith('/funding-sources')?json({_embedded:{'funding-sources':entries}}):undefined);
  await assert.rejects(f.client.listFundingSources(customer),error=>error instanceof DwollaWalletError);
 }
});


test('unpaginated funding-source proof requires absent next even without total or a usable href',async()=>{
 const entry={id:source,type:'bank',status:'verified',name:'Fixture bank',removed:false};
 for(const next of [{},{href:''},null,'',false,0,[],{href:`${sandbox}/customers/${customer}/funding-sources?offset=1`}]){
  const f=fixture({},call=>call.url.pathname.endsWith('/funding-sources')?json({_links:{next},_embedded:{'funding-sources':[entry]}}):undefined);
  await assert.rejects(f.client.assertFundingSourceBelongsToCustomer(source,customer),code('dwolla_incomplete_funding_sources'));
  assert.deepEqual(f.calls.map(call=>call.url.pathname),['/token','/',`/customers/${customer}/funding-sources`]);
 }
 const unpaginated=fixture({},call=>call.url.pathname.endsWith('/funding-sources')?json({_links:{self:{href:`${sandbox}/customers/${customer}/funding-sources`}},_embedded:{'funding-sources':[entry]}}):undefined);
 assert.equal((await unpaginated.client.assertFundingSourceBelongsToCustomer(source,customer)).id,source);
});
