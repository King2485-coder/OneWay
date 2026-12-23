'use strict';
const {createExistingOneWayStandardServices} = require('../services/standard/standard-host');

/** Existing real auth middleware is required; dev modes never reach the new
 * host. No Matrix admin credential is accepted from request headers/body. */
function standardCommunicationsRouter({Router, authenticate, db, mayCommunicate, deployment = {}} = {}) {
  if (typeof Router !== 'function' || typeof authenticate !== 'function') throw new Error('Existing authenticated router is required');
  const router = Router(), services = createExistingOneWayStandardServices({...deployment, policyDatabase: db, mayCommunicate});
  router.use(authenticate);
  router.all('*', async (req, res) => {
    if (req.authMode !== 'jwt') {res.status(401).json({error: 'authentication_required'}); return;}
    await services.handleStandardHTTP({url: req.originalUrl, method: req.method, headers: req.headers}, res);
  });
  return router;
}
module.exports = {standardCommunicationsRouter};
