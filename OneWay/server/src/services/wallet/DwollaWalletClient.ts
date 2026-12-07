// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import { createHmac, timingSafeEqual } from 'node:crypto';

// Provider protocol references (no SDK dependency):
// https://developers.dwolla.com/docs/api-reference/api-fundamentals/making-requests-and-authentication
// https://developers.dwolla.com/docs/api-reference/api-fundamentals/idempotency-key
// https://developers.dwolla.com/docs/webhook-events
export type DwollaEnvironment = 'sandbox' | 'production';
export type DwollaBinding = { environment: DwollaEnvironment; accountId: string };
export type DwollaWalletClientConfig = DwollaBinding & {
  clientId: string; clientSecret: string; allowSandboxMutations?: boolean;
  fetch?: typeof fetch; clock?: () => number; timeoutMs?: number;
};
export type DwollaCustomer = { id: string; type: string; status: string; correlationId: string | null };
export type DwollaIdentityQuestion={id:string;text:string;answers:{id:string;text:string}[]};
export type DwollaFundingSource = { id: string; type: string; status: string; name: string; removed: boolean; customerId?: string };
export type DwollaFundingSourceBalance = { fundingSourceId: string; currency: 'USD'; lastUpdated: string;
  balanceCents?: number; totalCents?: number; availableCents?: number; closingCents?: number };
export type DwollaTransferIntent = DwollaBinding & { sourceFundingSourceId: string; destinationFundingSourceId: string;
  amountCents: number; currency: 'USD'; idempotencyKey: string; correlationId: string };
export type DwollaTransfer = DwollaBinding & { id: string; status: string; amountCents: number; currency: 'USD';
  correlationId: string | null; sourceFundingSourceId: string | null; destinationFundingSourceId: string | null;
  sourceCustomerId: string | null; destinationCustomerId: string | null;
  fundingTransferId?: string | null; fundedTransferId?: string | null };
export type DwollaTransferFailure = { transferId:string; code:string; failedFundingSourceId:string; customerId:string };
export class DwollaWalletError extends Error {
  constructor(readonly code: string, readonly ambiguousMutation = false, readonly upstreamStatus?: number) {
    super(code); this.name = 'DwollaWalletError';
  }
}
const ORIGINS: Record<DwollaEnvironment, string> = { sandbox: 'https://api-sandbox.dwolla.com', production: 'https://api.dwolla.com' };
const ACCEPT = 'application/vnd.dwolla.v1.hal+json';
const MAX_BYTES = 1024 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const failure = (code: string, ambiguous = false, status?: number): never => { throw new DwollaWalletError(code, ambiguous, status); };
function id(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value)) return failure('dwolla_invalid_identifier'); return value.toLowerCase(); }
function object(value: unknown): Record<string, any> { if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('dwolla_invalid_response'); return value as Record<string, any>; }
function shortString(value: unknown, max = 256): string { if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f]/.test(value)) return failure('dwolla_invalid_response'); return value; }
function resourceId(href: unknown, environment: DwollaEnvironment, kind: string): string {
  if (typeof href !== 'string') return failure('dwolla_invalid_resource_link');
  let url: URL; try { url = new URL(href); } catch { return failure('dwolla_invalid_resource_link'); }
  if (url.origin !== ORIGINS[environment] || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== `/${kind}/${url.pathname.split('/')[2]}`) return failure('dwolla_invalid_resource_link');
  return id(url.pathname.split('/')[2]);
}
function href(value: Record<string, any>, relation: string): unknown { return value._links?.[relation]?.href; }
function cents(value: unknown, allowNegative = false): number {
  if (typeof value !== 'string' || !(allowNegative ? /^-?(0|[1-9][0-9]{0,13})(\.[0-9]{1,2})?$/ : /^(0|[1-9][0-9]{0,13})(\.[0-9]{1,2})?$/).test(value)) return failure('dwolla_invalid_amount');
  const negative = value.startsWith('-'), [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  const amount = (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (negative ? -1n : 1n);
  if (amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < BigInt(Number.MIN_SAFE_INTEGER)) return failure('dwolla_invalid_amount');
  return Number(amount);
}
function amount(value: unknown, allowNegative = false): number {
  const money = object(value); if (money.currency !== 'USD') return failure('dwolla_invalid_currency'); return cents(money.value, allowNegative);
}
function validateIntent(input: DwollaTransferIntent): DwollaTransferIntent {
  if (!['sandbox', 'production'].includes(input.environment)) return failure('dwolla_binding_mismatch');
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) return failure('dwolla_invalid_amount');
  if (input.currency !== 'USD') return failure('dwolla_invalid_currency');
  const normalized = { ...input, accountId: id(input.accountId), sourceFundingSourceId: id(input.sourceFundingSourceId),
    destinationFundingSourceId: id(input.destinationFundingSourceId), idempotencyKey: id(input.idempotencyKey), correlationId: id(input.correlationId) };
  if (normalized.sourceFundingSourceId === normalized.destinationFundingSourceId) return failure('dwolla_invalid_transfer');
  return normalized;
}

/** HTTP adapter only. It does not authorize a user, settle a ledger, or enable a payment program. */
export class DwollaWalletClient {
  readonly environment: DwollaEnvironment;
  readonly accountId: string;
  #clientId: string; #clientSecret: string; #fetch: typeof fetch; #clock: () => number; #timeout: number;
  #allowSandboxMutations: boolean;
  #token?: { value: string; expiresAt: number };
  #tokenPromise?: Promise<string>;
  #boundToken?: string;
  #bindingPromise?: { token: string; promise: Promise<void> };
  constructor(config: DwollaWalletClientConfig) {
    if (!['sandbox', 'production'].includes(config.environment) || typeof config.clientId !== 'string' || !config.clientId.length
      || config.clientId.length > 4096 || /[:\r\n\0]/.test(config.clientId) || typeof config.clientSecret !== 'string'
      || !config.clientSecret.length || config.clientSecret.length > 4096 || /[\r\n\0]/.test(config.clientSecret)) failure('dwolla_not_configured');
    this.environment = config.environment; this.accountId = id(config.accountId);
    this.#clientId = config.clientId; this.#clientSecret = config.clientSecret;
    this.#fetch = config.fetch ?? globalThis.fetch; this.#clock = config.clock ?? Date.now;
    this.#timeout = config.timeoutMs ?? 10000;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 30000) failure('dwolla_invalid_configuration');
    this.#allowSandboxMutations = config.allowSandboxMutations === true;
    Object.freeze(this); // Keep the declared provider account/environment immutable at runtime too.
  }
  assertBinding(binding: DwollaBinding): void {
    if (binding.environment !== this.environment || id(binding.accountId) !== this.accountId) failure('dwolla_binding_mismatch');
  }
  async verifyAccountBinding(): Promise<DwollaBinding> {
    await this.#authorizedToken(); return { environment: this.environment, accountId: this.accountId };
  }
  // Setup writes are deliberately sandbox-only while the consumer program is
  // unfinished. They never authorize or initiate a transfer.
  async createPersonalCustomer(input: {firstName:string;lastName:string;email:string;dateOfBirth:string;
    address1:string;city:string;state:string;postalCode:string;ssn:string;correlationId:string},operationId:string):Promise<string> {
    const result=await this.#setupPost('/customers',{...input,type:'personal'},operationId,201);
    return this.#setupLocation(result.headers,'customers');
  }
  async createBankAccount(customerId:string,input:{routingNumber:string;accountNumber:string;bankAccountType:'checking'|'savings';name:string},operationId:string):Promise<string> {
    const result=await this.#setupPost(`/customers/${id(customerId)}/funding-sources`,input,operationId,201);
    return this.#setupLocation(result.headers,'funding-sources');
  }
  async updatePersonalCustomer(customerId:string,input:{dateOfBirth:string;address1:string;city:string;state:string;postalCode:string;ssn:string},operationId:string):Promise<void>{
    await this.#setupPost(`/customers/${id(customerId)}`,{...input,type:'personal'},operationId,200);
  }
  async startIdentityQuestions(customerId:string,operationId:string):Promise<string>{
    const response=await this.#setupPost(`/customers/${id(customerId)}/kba`,undefined,operationId,201);
    return this.#setupLocation(response.headers,'kba');
  }
  async getIdentityQuestions(sessionId:string):Promise<DwollaIdentityQuestion[]>{
    const requested=id(sessionId),data=object(await this.#get(`/kba/${requested}`));
    if(id(data.id)!==requested||!Array.isArray(data.questions)||data.questions.length!==4)failure('dwolla_invalid_response');
    const questions:DwollaIdentityQuestion[]=data.questions.map((q:unknown)=>{
      const question=object(q);if(!Array.isArray(question.answers)||question.answers.length<2||question.answers.length>20)failure('dwolla_invalid_response');
      return{id:shortString(question.id,64),text:shortString(question.text,1000),answers:question.answers.map((a:unknown)=>{const answer=object(a);return{id:shortString(answer.id,64),text:shortString(answer.text,1000)};})};
    });
    if(new Set(questions.map(q=>q.id)).size!==4||questions.some(q=>new Set(q.answers.map(a=>a.id)).size!==q.answers.length))failure('dwolla_invalid_response');
    return questions;
  }
  async answerIdentityQuestions(sessionId:string,answers:{questionId:string;answerId:string}[],operationId:string):Promise<void>{
    if(answers.length!==4)failure('dwolla_invalid_response');
    await this.#setupPost(`/kba/${id(sessionId)}`,{answers},operationId,200);
  }
  async uploadIdentityDocument(customerId:string,data:Uint8Array,mime:string,documentType:'passport'|'license'|'idCard'|'other',operationId:string):Promise<string>{
    if(this.environment!=='sandbox'||!this.#allowSandboxMutations)failure('dwolla_setup_disabled');
    if(data.length<4||data.length>5*1024*1024||!['image/jpeg','image/png','application/pdf'].includes(mime)||!['passport','license','idCard','other'].includes(documentType))failure('dwolla_invalid_document');
    const token=await this.#authorizedToken(),form=new FormData();form.set('documentType',documentType);
    form.set('file',new Blob([Uint8Array.from(data).buffer],{type:mime}),mime==='application/pdf'?'identity.pdf':mime==='image/png'?'identity.png':'identity.jpg');
    const response=await this.#http(`/customers/${id(customerId)}/documents`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Idempotency-Key':id(operationId)},body:form},true,false);
    if(response.status!==201)failure('dwolla_invalid_creation_response',true,response.status);
    return this.#setupLocation(response.headers,'documents');
  }
  async removeBankAccount(fundingSourceId:string,operationId:string):Promise<void>{
    await this.#setupPost(`/funding-sources/${id(fundingSourceId)}`,{removed:true},operationId,200);
  }
  async initiateBankVerification(fundingSourceId:string,operationId:string):Promise<void> {
    // Current API reference documents 200; the verification guide documents 201.
    // Both are successful initiation responses; neither permits an automatic retry.
    await this.#setupPost(`/funding-sources/${id(fundingSourceId)}/micro-deposits`,undefined,operationId,[200,201]);
  }
  async verifyBankAmounts(fundingSourceId:string,amounts:[number,number],operationId:string):Promise<void> {
    if(!amounts.every(value=>Number.isInteger(value)&&value>=1&&value<=99))failure('dwolla_invalid_amount');
    await this.#setupPost(`/funding-sources/${id(fundingSourceId)}/micro-deposits`,{
      amount1:{value:(amounts[0]/100).toFixed(2),currency:'USD'},amount2:{value:(amounts[1]/100).toFixed(2),currency:'USD'}},operationId,200);
  }
  #setupLocation(headers:Headers,kind:string):string {
    try { return resourceId(headers.get('location'),this.environment,kind); }
    catch { return failure('dwolla_invalid_creation_response',true); }
  }
  async #setupPost(path:string,body:unknown,operationId:string,expected:number|readonly number[]) {
    if(this.environment!=='sandbox'||!this.#allowSandboxMutations)failure('dwolla_setup_disabled');
    const token=await this.#authorizedToken();
    const response=await this.#http(path,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':ACCEPT,'Idempotency-Key':id(operationId)},body:JSON.stringify(body)},true,false);
    if(!(typeof expected==='number'?response.status===expected:expected.includes(response.status)))failure('dwolla_invalid_creation_response',true,response.status);
    return response;
  }
  async getCustomer(customerId: string): Promise<DwollaCustomer> {
    const requested = id(customerId), data = object(await this.#get(`/customers/${requested}`));
    this.#checkResource(data, 'customers', requested);
    return { id: requested, type: shortString(data.type), status: shortString(data.status), correlationId: data.correlationId == null ? null : shortString(data.correlationId) };
  }
  async listFundingSources(customerId: string, includeRemoved = false): Promise<DwollaFundingSource[]> {
    if (typeof includeRemoved !== 'boolean') failure('dwolla_invalid_configuration');
    const owner = id(customerId), active = await this.#fundingSourcesPage(owner, false);
    if (!includeRemoved) return active;
    // Actual provider responses filter removed=true to removed-only sources.
    // Reconciliation needs both complete collections, including active banks.
    const historical = await this.#fundingSourcesPage(owner, true), union = new Map(active.map(source => [source.id, source]));
    for (const source of historical) {
      const previous = union.get(source.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(source)) failure('dwolla_inconsistent_funding_sources');
      union.set(source.id, source);
    }
    if (union.size > 200) failure('dwolla_incomplete_funding_sources');
    return [...union.values()];
  }
  async #fundingSourcesPage(owner: string, removed: boolean): Promise<DwollaFundingSource[]> {
    const data = object(await this.#get(`/customers/${owner}/funding-sources?removed=${removed ? 'true' : 'false'}`));
    const embedded = object(data._embedded)['funding-sources'];
    // Dwolla's bounded all-sources response can omit total. A supplied count
    // must still describe this complete collection; pagination is not followed.
    if (!Array.isArray(embedded) || embedded.length > 200 ||
      (data.total !== undefined && (!Number.isSafeInteger(data.total) || data.total < 0 || data.total !== embedded.length)) ||
      Object.hasOwn(data._links ?? {}, 'next')) failure('dwolla_incomplete_funding_sources');
    if (Object.hasOwn(data._links ?? {}, 'customer') && resourceId(href(data, 'customer'), this.environment, 'customers') !== owner) failure('dwolla_funding_source_not_owned');
    const result: DwollaFundingSource[] = embedded.map((value: unknown) => {
      const source = object(value);
      if (Object.hasOwn(source._links ?? {}, 'customer') && resourceId(href(source, 'customer'), this.environment, 'customers') !== owner) failure('dwolla_funding_source_not_owned');
      return { ...this.#fundingSource(source), customerId: owner };
    });
    if (new Set(result.map(source => source.id)).size !== result.length) failure('dwolla_invalid_response');
    return result;
  }
  async getFundingSource(fundingSourceId: string): Promise<DwollaFundingSource> {
    const requested = id(fundingSourceId), data = object(await this.#get(`/funding-sources/${requested}`));
    this.#checkResource(data, 'funding-sources', requested); return this.#fundingSource(data);
  }
  async assertFundingSourceBelongsToCustomer(fundingSourceId: string, customerId: string): Promise<DwollaFundingSource> {
    const requested = id(fundingSourceId), sources = await this.listFundingSources(customerId);
    const found = sources.find(source => source.id === requested && !source.removed);
    if (!found) return failure('dwolla_funding_source_not_owned'); return found;
  }
  async getFundingSourceBalance(fundingSourceId: string): Promise<DwollaFundingSourceBalance> {
    const requested = id(fundingSourceId), data = object(await this.#get(`/funding-sources/${requested}/balance`));
    const result: DwollaFundingSourceBalance = { fundingSourceId: requested, currency: 'USD', lastUpdated: shortString(data.lastUpdated) };
    if (!Number.isFinite(Date.parse(result.lastUpdated))) failure('dwolla_invalid_response');
    const fields = ['balance', 'total', 'available', 'closing'] as const;
    for (const field of fields) if (data[field] !== undefined) result[`${field}Cents`] = amount(data[field], true);
    if (!fields.some(field => data[field] !== undefined)) failure('dwolla_invalid_response');
    return result;
  }
  /** Recovery discovery only. An incomplete search cannot establish that a
   * unique transfer exists, and it never authorizes another submission. */
  async listCustomerTransfers(customerId:string,correlationId:string):Promise<DwollaTransfer[]> {
    const owner=id(customerId),correlation=id(correlationId);
    const data=object(await this.#get(`/customers/${owner}/transfers?correlationId=${correlation}&limit=10`));
    const values=object(data._embedded).transfers;
    if(!Array.isArray(values)||values.length>10||!Number.isSafeInteger(data.total)||data.total!==values.length||
      Object.hasOwn(data._links??{},'next'))failure('dwolla_incomplete_transfer_search');
    const ids=values.map((raw:unknown)=>{const value=object(raw),requested=id(value.id);this.#checkResource(value,'transfers',requested);
      if(value.correlationId!==correlation)failure('dwolla_transfer_search_mismatch');return requested;});
    if(new Set(ids).size!==ids.length)failure('dwolla_incomplete_transfer_search');
    const transfers:DwollaTransfer[]=[];
    for(const requested of ids){
      const value=await this.getTransfer(requested);
      if(value.correlationId!==correlation||value.sourceCustomerId!==owner&&value.destinationCustomerId!==owner)
        failure('dwolla_transfer_search_mismatch');
      transfers.push(value);
    }
    return transfers;
  }
  async getTransfer(transferId: string): Promise<DwollaTransfer> {
    const requested = id(transferId), data = object(await this.#get(`/transfers/${requested}`));
    this.#checkResource(data, 'transfers', requested);
    const endpoint = (side: string, kind: 'funding-sources' | 'customers'): string | null => {
      const explicit = kind === 'funding-sources' ? href(data, `${side}-funding-source`) : undefined;
      if (explicit !== undefined) return resourceId(explicit, this.environment, kind);
      const value = href(data, side); if (value === undefined) return null;
      // Customer links are not evidence of which bank/balance was used.
      let url: URL; try { url = new URL(String(value)); } catch { return failure('dwolla_invalid_resource_link'); }
      if (url.origin !== ORIGINS[this.environment] || url.username || url.password || url.search || url.hash) failure('dwolla_invalid_resource_link');
      if (!url.pathname.startsWith(`/${kind}/`)) return null;
      return resourceId(value, this.environment, kind);
    };
    // An unrecognized transfer-to-transfer relation cannot silently add a leg.
    for (const [relation, value] of Object.entries(data._links ?? {})) {
      const link = (value as any)?.href;
      if (typeof link === 'string' && !['self','cancel','funding-transfer','funded-transfer'].includes(relation)) {
        let parsed:URL; try { parsed=new URL(link); } catch { continue; }
        if (/^\/transfers\/[0-9a-f-]{36}$/i.test(parsed.pathname)) failure('dwolla_unrecognized_transfer_link');
      }
    }
    return { environment: this.environment, accountId: this.accountId, id: requested, status: shortString(data.status), amountCents: amount(data.amount), currency: 'USD',
      correlationId: data.correlationId == null ? null : id(data.correlationId), sourceFundingSourceId: endpoint('source', 'funding-sources'),
      destinationFundingSourceId: endpoint('destination', 'funding-sources'), sourceCustomerId: endpoint('source', 'customers'), destinationCustomerId: endpoint('destination', 'customers'),
      fundingTransferId: href(data,'funding-transfer') === undefined ? null : resourceId(href(data,'funding-transfer'),this.environment,'transfers'),
      fundedTransferId: href(data,'funded-transfer') === undefined ? null : resourceId(href(data,'funded-transfer'),this.environment,'transfers') };
  }
  async getTransferFailure(transferId:string):Promise<DwollaTransferFailure> {
    const requested=id(transferId),data=object(await this.#get(`/transfers/${requested}/failure`));
    if(href(data,'self')!==undefined && href(data,'self')!==`${ORIGINS[this.environment]}/transfers/${requested}/failure`)failure('dwolla_resource_mismatch');
    if(typeof data.code!=='string'||!/^R[0-9]{2}$/.test(data.code))failure('dwolla_invalid_response');
    return{transferId:requested,code:data.code,failedFundingSourceId:resourceId(href(data,'failed-funding-source'),this.environment,'funding-sources'),
      customerId:resourceId(href(data,'customer'),this.environment,'customers')};
  }
  async createTransfer(input: DwollaTransferIntent): Promise<{ id: string; location: string; environment: DwollaEnvironment; accountId: string }> {
    // Deliberately cannot be enabled for production through environment flags or configuration.
    if (this.environment === 'production' || !this.#allowSandboxMutations) failure('dwolla_execution_disabled');
    const intent = validateIntent(input); this.assertBinding(intent);
    const decimal = BigInt(intent.amountCents), origin = ORIGINS[this.environment];
    const body = JSON.stringify({ _links: { source: { href: `${origin}/funding-sources/${intent.sourceFundingSourceId}` },
      destination: { href: `${origin}/funding-sources/${intent.destinationFundingSourceId}` } },
      amount: { currency: 'USD', value: `${decimal / 100n}.${String(decimal % 100n).padStart(2, '0')}` }, correlationId: intent.correlationId });
    const token = await this.#authorizedToken();
    const response = await this.#http('/transfers', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': ACCEPT, 'Idempotency-Key': intent.idempotencyKey }, body }, true, false);
    if (response.status !== 201) failure('dwolla_invalid_creation_response', true, response.status);
    let created: string;
    try { created = resourceId(response.headers.get('location'), this.environment, 'transfers'); }
    catch { return failure('dwolla_invalid_creation_response', true, response.status); }
    return { id: created, location: `${origin}/transfers/${created}`, environment: this.environment, accountId: this.accountId };
  }
  #checkResource(data: Record<string, any>, kind: string, requested: string): void {
    if (id(data.id) !== requested) failure('dwolla_resource_mismatch');
    if (href(data, 'self') !== undefined && resourceId(href(data, 'self'), this.environment, kind) !== requested) failure('dwolla_resource_mismatch');
  }
  #fundingSource(value: unknown): DwollaFundingSource {
    const data = object(value), sourceId = id(data.id); this.#checkResource(data, 'funding-sources', sourceId);
    if (data.removed !== undefined && typeof data.removed !== 'boolean') failure('dwolla_invalid_response');
    return { id: sourceId, type: shortString(data.type), status: shortString(data.status), name: shortString(data.name), removed: data.removed === true };
  }
  async #get(path: string): Promise<unknown> {
    const token = await this.#authorizedToken();
    try { return (await this.#http(path, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })).body; }
    catch (error) { if (error instanceof DwollaWalletError && error.upstreamStatus === 401) {
      if (this.#token?.value === token) this.#token = undefined;
      if (this.#boundToken === token) this.#boundToken = undefined;
    } throw error; }
  }
  async #authorizedToken(): Promise<string> {
    const token = await this.#accessToken();
    if (this.#boundToken === token) return token;
    if (this.#bindingPromise?.token === token) { await this.#bindingPromise.promise; return token; }
    const promise = (async () => {
      const root = object((await this.#http('/', { method: 'GET', headers: { Authorization: `Bearer ${token}` } })).body);
      if (resourceId(href(root, 'account'), this.environment, 'accounts') !== this.accountId) failure('dwolla_binding_mismatch');
      this.#boundToken = token;
    })();
    this.#bindingPromise = { token, promise };
    try { await promise; return token; }
    catch (error) { if (error instanceof DwollaWalletError && error.upstreamStatus === 401) {
      if (this.#token?.value === token) this.#token = undefined;
      if (this.#boundToken === token) this.#boundToken = undefined;
    } throw error; }
    finally { if (this.#bindingPromise?.promise === promise) this.#bindingPromise = undefined; }
  }
  async #accessToken(): Promise<string> {
    if (this.#token && this.#clock() < this.#token.expiresAt) return this.#token.value;
    if (this.#tokenPromise) return this.#tokenPromise;
    this.#boundToken = undefined;
    const promise = (async () => {
      const response = object((await this.#http('/token', { method: 'POST', headers: {
        Authorization: 'Basic ' + Buffer.from(`${this.#clientId}:${this.#clientSecret}`, 'utf8').toString('base64'),
        // OAuth token responses are JSON, not the HAL resource media type.
        Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' })).body);
      if (typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer' || !Number.isSafeInteger(response.expires_in) || response.expires_in < 1 || response.expires_in > 86400) failure('dwolla_invalid_token');
      const value = shortString(response.access_token, 8192);
      this.#token = { value, expiresAt: this.#clock() + response.expires_in * 1000 - Math.min(30000, response.expires_in * 100) };
      return value;
    })();
    this.#tokenPromise = promise;
    try { return await promise; } finally { if (this.#tokenPromise === promise) this.#tokenPromise = undefined; }
  }
  async #http(path: string, init: RequestInit, mutation = false, parseBody = true): Promise<{ status: number; headers: Headers; body: unknown }> {
    const url = new URL(path, ORIGINS[this.environment]);
    if (url.origin !== ORIGINS[this.environment]) failure('dwolla_invalid_resource_link');
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new DwollaWalletError('dwolla_timeout', mutation)); }, this.#timeout); });
    try {
      return await Promise.race([timeout, (async () => {
        const response = await this.#fetch(url, { ...init, headers: { Accept: ACCEPT, ...init.headers }, redirect: 'error', signal: controller.signal });
        if (response.redirected) failure('dwolla_redirect_refused', mutation);
        if (!response.ok) failure(response.status === 401 || response.status === 403 ? 'dwolla_authorization_failed' : 'dwolla_provider_rejected', mutation && (response.status >= 500 || response.status === 409), response.status);
        if (!parseBody) { await response.body?.cancel(); return { status: response.status, headers: response.headers, body: null }; }
        if (response.status !== 200) failure('dwolla_invalid_response', mutation, response.status);
        const size = response.headers.get('content-length');
        if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_BYTES)) failure('dwolla_response_too_large', mutation);
        const reader = response.body?.getReader(); if (!reader) return failure('dwolla_invalid_response', mutation);
        const chunks: Uint8Array[] = []; let count = 0;
        try { for (;;) { const item = await reader.read(); if (item.done) break; count += item.value.byteLength;
          if (count > MAX_BYTES) failure('dwolla_response_too_large', mutation); chunks.push(item.value); }
        } finally { await reader.cancel().catch(() => {}); }
        let body: unknown; try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { return failure('dwolla_invalid_response', mutation); }
        return { status: response.status, headers: response.headers, body };
      })()]);
    } catch (error) { if (error instanceof DwollaWalletError) throw error; return failure('dwolla_network_unavailable', mutation); }
    finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
}

/** Full proof is required; customer-only links cannot authorize settlement. */
export function assertDwollaTransferMatches(transfer: DwollaTransfer, input: DwollaTransferIntent): void {
  const expected = validateIntent(input);
  if (transfer.environment !== expected.environment || transfer.accountId !== expected.accountId || transfer.amountCents !== expected.amountCents
    || transfer.currency !== expected.currency || transfer.correlationId !== expected.correlationId
    || transfer.sourceFundingSourceId !== expected.sourceFundingSourceId || transfer.destinationFundingSourceId !== expected.destinationFundingSourceId) failure('dwolla_transfer_mismatch');
}

export function verifyDwollaWebhookSignature(raw: Buffer, signature: string | undefined, secret: string): boolean {
  if (!Buffer.isBuffer(raw) || raw.length > MAX_BYTES || typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32
    || Buffer.byteLength(secret, 'utf8') > 4096 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
