import {requireDurablePolicyGuard} from './durable-policy-guard.mjs';
import {StandardPolicyMutationHeld} from './oneway-mutation-integration.mjs';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** One immutable startup decision, paired with the mandatory Matrix mount.
 * Disabled/unavailable mode MUST keep Matrix permanently held for this process,
 * while original OneWay safety/business writes remain unchanged. Configured
 * mode never falls back on busy locks, revoked release or an action failure. */
export function createStandardMutationBridge({enabled = false, guard} = {}) {
  let configured = false;
  try {requireDurablePolicyGuard(guard); configured = enabled === true && guard.isAvailable() === true;} catch {}
  const run = async (owners, action) => {
    if (typeof action !== 'function') throw new StandardPolicyMutationHeld();
    if (!configured) return action();
    if (!Array.isArray(owners) || owners.length < 1 || owners.length > 64 ||
        owners.some(owner => typeof owner !== 'string' || !UUID.test(owner))) throw new StandardPolicyMutationHeld();
    let failure;
    const result = await guard.runForOwners(owners, async () => {
      try {return await action();} catch (error) {failure = error; throw error;}
    });
    if (failure) throw failure;
    if (result.state !== 'COMPLETE') throw new StandardPolicyMutationHeld();
    return result.value;
  };
  const wrap = action => {
    if (!configured) return action; // Exact original handler identity/behavior.
    return async (req, res, next) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !UUID.test(req.userId ?? '')) return action(req, res, next);
      try {return await run([req.userId], () => action(req, res, next));}
      catch (error) {
        if (error instanceof StandardPolicyMutationHeld && !res.headersSent) return res.status(503).json({error: error.code});
        return next(error);
      }
    };
  };
  return Object.freeze({
    mode: configured ? 'configured' : 'disabled',
    withOwners: run,
    wrapAuthenticatedOwnerHandler: wrap,
  });
}

/** Install only after existing authentication middleware. Wraps the registered
 * awaited final action; it never holds a lock merely until socket finish/close.
 * Thus an aborted client cannot release authority before the DB action settles.
 * Final handlers must return their real asynchronous work (not fire-and-forget). */
export function installStandardMutationRouteGuards(router, bridge) {
  if (!router || !['configured', 'disabled'].includes(bridge?.mode)) throw new Error('Invalid Standard mutation bridge');
  if (bridge.mode === 'disabled') return router;
  for (const method of ['post', 'put', 'patch', 'delete']) {
    const register = router[method];
    if (typeof register !== 'function') throw new Error('Invalid existing OneWay router');
    router[method] = function(route, ...handlers) {
      if (handlers.length < 1 || typeof handlers.at(-1) !== 'function') throw new Error('Async OneWay action is required');
      const wrapped = [...handlers]; wrapped[wrapped.length - 1] = bridge.wrapAuthenticatedOwnerHandler(wrapped.at(-1));
      return register.call(this, route, ...wrapped);
    };
  }
  return router;
}

