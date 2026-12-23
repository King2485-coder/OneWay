import {requireAdmittedStandardConfiguration, sameAdmittedStandardConfiguration} from '../../../standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {validateOperatorConfiguration} from '../../../standard-runtime/ServerBridge/standard-communications-bridge.mjs';

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const identifier = (value, max = 255) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x20\x7f]/.test(value);
export const integer = value => Number.isSafeInteger(value) && value >= 0;
export const held = (code = 'account_setup_unavailable') => ({state: 'HELD', code});
export function fresh(value, now) {
  return integer(value?.checkedAtMilliseconds) && integer(value?.validUntilMilliseconds) &&
    value.checkedAtMilliseconds <= now && now - value.checkedAtMilliseconds <= 60000 &&
    value.validUntilMilliseconds > now && value.validUntilMilliseconds <= now + 60000;
}
export function bearer(value) {
  return typeof value === 'string' && /^Bearer [!-~]{1,8192}$/.test(value) && !/[\r\n]/.test(value) ? value : null;
}
export function fixedOrigin(value, allowedHosts = ['matrix.oneway.is', 'matrix-qa.oneway.is']) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash ||
      !Array.isArray(allowedHosts) || !allowedHosts.includes(u.hostname)) throw new Error('Invalid Matrix origin');
  return u.origin;
}
export function localUser(value, origin) {
  return typeof value === 'string' && /^@[a-z0-9._=\/-]+:[^\s/]+$/.test(value) && value.length <= 255 &&
    value.slice(value.indexOf(':') + 1) === new URL(origin).host;
}
export function createContext({enabled = false, getEffectiveConfiguration, now = () => Date.now()} = {}) {
  let provider;
  try {if (enabled) provider = requireAdmittedStandardConfiguration(getEffectiveConfiguration);} catch {}
  const capture = async () => {
    if (!provider) return null;
    try {
      const raw = await provider(), config = validateOperatorConfiguration(raw);
      return sameAdmittedStandardConfiguration(raw, raw, now()) && config.enabled && config.releaseAuthorized ? {raw, config} : null;
    } catch {return null;}
  };
  return {capture, async same(initial) {
    const current = await capture();
    return !!current && sameAdmittedStandardConfiguration(initial?.raw, current.raw, now()) ? current : null;
  }, account(context, ownerID) {
    const item = context?.config.accounts.get(ownerID);
    return UUID.test(ownerID ?? '') && item?.enabled ? item : null;
  }};
}
export async function boundedJSON(response, statuses = [200], maximum = 65536) {
  if (!statuses.includes(response.status) || response.redirected ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Error('Unavailable Matrix response');
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maximum) throw new Error('Oversized Matrix response');
  const reader = response.body?.getReader(); if (!reader) throw new Error('Unavailable Matrix response');
  const chunks = []; let size = 0;
  for (;;) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.length;
    if (size > maximum) {await reader.cancel(); throw new Error('Oversized Matrix response');}
    chunks.push(part.value);
  }
  const data = new Uint8Array(size); let offset = 0;
  for (const part of chunks) {data.set(part, offset); offset += part.length;}
  return {status: response.status, value: JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(data))};
}
export function createMatrixHTTP({matrixOrigin, allowedHosts, fetcher = fetch, timeoutMs = 5000} = {}) {
  const origin = fixedOrigin(matrixOrigin, allowedHosts);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw new Error('Invalid request bound');
  return {origin, async request(path, {method = 'GET', authorization, body, statuses = [200]} = {}) {
    if (typeof path !== 'string' || !path.startsWith('/_matrix/') && !path.startsWith('/_synapse/admin/') ||
        !['GET', 'POST'].includes(method) || authorization !== undefined && !bearer(authorization)) throw new Error('Invalid Matrix request');
    const url = new URL(path, origin);
    if (url.origin !== origin || url.hash || url.username || url.password) throw new Error('Invalid Matrix request');
    return boundedJSON(await fetcher(url, {method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
      headers: {accept: 'application/json', ...(authorization ? {authorization} : {}), ...(body === undefined ? {} : {'content-type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})}), statuses);
  }};
}

