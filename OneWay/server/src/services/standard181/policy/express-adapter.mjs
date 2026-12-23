import {createStandardRequestPolicy} from './standard-request-policy.mjs';
import {createStandardMutationBridge} from './oneway-mutation-bridge.mjs';

const RAW_ORIGIN = 'http://127.0.0.1:17631';
const HEADERS = {'content-type': 'application/json', 'cache-control': 'private, no-store'};
const held = () => new Response('{"errcode":"M_FORBIDDEN","error":"OneWay Standard policy is unavailable."}', {status: 503, headers: HEADERS});

/** Actual existing OneWay model/predicate binding. No new account rule or
 * alternate contact/block approximation; missing readers fail closed. */
export function createOneWayDatabasePolicyReaders({db, mayCommunicate} = {}) {
  return Object.freeze({
    readAccount: async ownerID => {
      if (typeof db?.user?.findUnique !== 'function') return null;
      return db.user.findUnique({where: {id: ownerID},
        select: {id: true, accountStatus: true, loginDisabledAt: true, publicProfileHiddenAt: true}});
    },
    mayCommunicate: async (ownerID, peerID) => typeof mayCommunicate === 'function' &&
      await mayCommunicate(db, ownerID, peerID) === true,
  });
}

/** Fixed loopback dispatch. Incoming Host, absolute URI origin, cookies,
 * forwarded headers and client-provided admin credentials cannot select the
 * upstream. Deployment must bind raw Tuwunel only on this private interface. */
export function createFixedPrivateMatrixDispatch({fetcher = fetch, timeoutMs = 45000, maximumBytes = 1024 * 1024} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 ||
      !Number.isSafeInteger(maximumBytes) || maximumBytes < 1024 || maximumBytes > 4 * 1024 * 1024) throw new Error('Invalid private Matrix dispatch bound');
  return async request => {
    const input = new URL(request.url);
    if (!input.pathname.startsWith('/_matrix/client/') || input.username || input.password || input.hash) return held();
    const target = new URL(input.pathname + input.search, RAW_ORIGIN);
    if (target.origin !== RAW_ORIGIN) return held();
    const headers = new Headers();
    for (const name of ['authorization', 'content-type']) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    let body;
    if (!['GET', 'HEAD'].includes(request.method)) {
      body = new Uint8Array(await request.arrayBuffer());
      if (body.byteLength > maximumBytes) return held();
    }
    return fetcher(target, {method: request.method, headers, ...(body === undefined ? {} : {body}),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)});
  };
}
async function incomingBody(req, maximumBytes) {
  if (['GET', 'HEAD'].includes(req.method)) return undefined;
  // Mount before parsers. Never reconstruct encrypted/login bytes from req.body.
  if (req.body !== undefined || req.readableEnded) throw new Error('gateway_must_precede_body_parser');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += value.length;
    if (size > maximumBytes) throw new Error('standard_request_bound');
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

/** Mandatory /_matrix mount on every Host, before body parsers/fallbacks.
 * No listener/admin path. This adapter never calls next: even unknown Matrix
 * paths are answered by the fail-closed policy rather than falling through. */
export function createStandardMatrixExpressMiddleware({sessions = {}, db, mayCommunicate,
  fetcher, timeoutMs, maximumBytes = 1024 * 1024, ...options} = {}) {
  const readers = createOneWayDatabasePolicyReaders({db, mayCommunicate});
  const policy = createStandardRequestPolicy({...options, ...readers, maximumBytes,
    resolveSession: (...args) => typeof sessions.resolveSession === 'function' ? sessions.resolveSession(...args) : null,
    handleLogin: typeof sessions.handleLogin === 'function' ? body => sessions.handleLogin(body) : undefined,
    handleRefresh: typeof sessions.handleRefresh === 'function' ? body => sessions.handleRefresh(body) : undefined,
    handleLogout: typeof sessions.handleLogout === 'function' ? input => sessions.handleLogout(input) : undefined});
  const dispatch = createFixedPrivateMatrixDispatch({fetcher, timeoutMs, maximumBytes});
  return async (req, res, _next) => {
    let result;
    try {
      const original = req.originalUrl ?? req.url;
      if (!await policy.ready() || typeof original !== 'string' || !original.startsWith('/_matrix/') || original.startsWith('//')) result = held();
      else {
        const headers = new Headers();
        for (const name of ['authorization', 'content-type', 'content-length']) {
          const value = req.headers?.[name];
          if (typeof value === 'string') headers.set(name, value);
        }
        const body = await incomingBody(req, maximumBytes);
        const request = new Request('https://standard-policy.invalid' + original, {method: req.method, headers, ...(body === undefined ? {} : {body})});
        result = await policy(request, dispatch);
      }
    } catch {result = held();}
    try {
      res.status(result.status);
      for (const [name, value] of result.headers) res.set(name, value);
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch {if (!res.headersSent) res.status(503).end();}
  };
}

/** Pair this immutable mount and mutation bridge at startup. An unavailable
 * guard can never later activate this process merely by creating a directory. */
export function createStandardPolicyRuntime({standardConfigured = false, guard, ...options} = {}) {
  const mutations = createStandardMutationBridge({enabled: standardConfigured, guard});
  const middleware = mutations.mode === 'configured'
    ? createStandardMatrixExpressMiddleware({...options, guard})
    : async (_req, res, _next) => {
      const result = held(); res.status(result.status);
      for (const [name, value] of result.headers) res.set(name, value);
      res.end(Buffer.from(await result.arrayBuffer()));
    };
  return Object.freeze({middleware, mutations, mode: mutations.mode});
}

