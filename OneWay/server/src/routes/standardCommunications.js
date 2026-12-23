'use strict';
const {createExistingOneWayStandardServices} = require('../services/standard/standard-host');

/** Existing real auth middleware is required; dev modes never reach the new
 * host. No Matrix admin credential is accepted from request headers/body. */
function standardCommunicationsRouter({Router, authenticate, db, mayCommunicate, deployment = {}, getDeployment} = {}) {
  if (typeof Router !== 'function' || typeof authenticate !== 'function') throw new Error('Existing authenticated router is required');
  if (getDeployment !== undefined && typeof getDeployment !== 'function') throw new Error('Invalid Standard deployment provider');
  const router = Router(), services = getDeployment ? null : createExistingOneWayStandardServices({...deployment, policyDatabase: db, mayCommunicate});
  const requests = new WeakMap();
  if (getDeployment) router.use(async (req, res, next) => {
    try {
      const current = await getDeployment();
      if (current) {
        requests.set(req, createExistingOneWayStandardServices({...current, policyDatabase: db, mayCommunicate}));
        next(); return;
      }
    } catch {}
    // Readiness precedes the existing auth middleware because that middleware
    // performs a database lookup. No missing configuration may trigger it.
    res.status(503).set({'content-type': 'application/json', 'cache-control': 'private, no-store'}).json({error: 'standard_not_configured'});
  });
  router.use(authenticate);
  router.all('*', async (req, res) => {
    if (req.authMode !== 'jwt') {res.status(401).json({error: 'authentication_required'}); return;}
    await (requests.get(req) ?? services).handleStandardHTTP({url: req.originalUrl, method: req.method, headers: req.headers}, res);
  });
  return router;
}
module.exports = {standardCommunicationsRouter};
