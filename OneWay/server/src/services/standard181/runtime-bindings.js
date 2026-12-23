'use strict';
// One coherent immutable startup composition. Structural selection is not
// admission: every positive account/policy operation uses the unchanged core.
const {createStandardDeploymentLoader, STANDARD_DEPLOYMENT_ENVIRONMENT} = require('../standard/standard-bootstrap');
const {createAccountSetupGraph} = require('./account/composed-services.mjs');
const {createProtectedAccountSetupSources, inspectProtectedSetupFile, inspectProtectedSetupDirectory} = require('./account/protected-setup-loader.mjs');
const {createProtectedProvisioningSources} = require('./account/protected-provisioning.mjs');
const {createDurableSessionRegistry} = require('./account/durable-session-registry.mjs');
const {createDurablePolicyGuard} = require('./policy/durable-policy-guard.mjs');
const {createStandardPolicyRuntime} = require('./policy/express-adapter.mjs');
const {createAdmittedAuthorizationReaders} = require('./policy/admitted-authorization.mjs');
const {createLoopbackMatrixMetadata} = require('./policy/private-matrix-metadata.mjs');
const {createStandardPrivatePolicyHandler} = require('./policy/private-policy-callback.mjs');
const {createOwnedHistoryMetadataReaders} = require('./policy/owned-history-metadata.mjs');
const {createStandardPrivatePolicyListener} = require('./private-policy-listener');
const {createActualStandardRuntimeReaders} = require('./runtime-capability');
const ROOT = '/app/data/standard181';
const GUARD = ROOT + '/guard', SESSIONS = ROOT + '/sessions';
const CALLBACK = ROOT + '/protected/policy-callback-authorization';

function createStandard181Runtime({application, Router, authenticate, db, mayCommunicate,
  environment = process.env, now = () => Date.now()} = {}) {
  if (!application || typeof Router !== 'function' || typeof authenticate !== 'function' ||
      typeof mayCommunicate !== 'function') throw new Error('Actual OneWay runtime bindings required');
  const names = [...Object.values(STANDARD_DEPLOYMENT_ENVIRONMENT), 'ONEWAY_STANDARD_PROVISIONING_FILE'];
  const selectedEnvironment = Object.freeze(Object.fromEntries(names.map(name => [name, environment[name]])));
  const sources = createProtectedAccountSetupSources(selectedEnvironment, {now});
  const guard = createDurablePolicyGuard({directory: GUARD});
  const registry = createDurableSessionRegistry({directory: SESSIONS, now});
  let selected = false;
  try {
    if (sources) {
      for (const directory of [GUARD, SESSIONS, sources.reviewedEvidenceDirectory, sources.reviewedArtifactDirectory]) inspectProtectedSetupDirectory(directory);
      inspectProtectedSetupFile(selectedEnvironment.ONEWAY_STANDARD_OPERATOR_FILE, 1024 * 1024);
      inspectProtectedSetupFile(selectedEnvironment.ONEWAY_STANDARD_RELEASE_TRUST_FILE, 80 * 1024);
      inspectProtectedSetupFile(selectedEnvironment.ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE, 8201);
      inspectProtectedSetupFile(CALLBACK, 8192);
      selected = guard.isAvailable() === true;
    }
  } catch {selected = false;}
  let actualReaders, provisioning;
  const graph = createAccountSetupGraph({deployment: sources ?? {}, enabled: selected, writesEnabled: selected,
    registry, guard, db, mayCommunicate, coHosted: true, now,
    provisioning: ({getEffectiveConfiguration}) => {
      provisioning = createProtectedProvisioningSources({environment: selectedEnvironment, getEffectiveConfiguration, now,
        readRuntimeCapability: () => actualReaders?.readRuntimeCapability() ?? null,
        readEnforcementReadiness: input => actualReaders?.readEnforcementReadiness(input) ?? null});
      return provisioning ?? {};
    }});
  const formerProvisionerIDs = Object.freeze(provisioning?.provisionerUserID ? [provisioning.provisionerUserID] : []);
  const credentials = createAdmittedAuthorizationReaders({getEffectiveConfiguration: graph.getEffectiveConfiguration,
    metadataAuthorizationFile: selectedEnvironment.ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE,
    callbackTokenFile: CALLBACK, now});
  const metadata = createLoopbackMatrixMetadata({getEffectiveConfiguration: graph.getEffectiveConfiguration,
    readAuthorization: credentials.readMetadataAuthorization, formerProvisionerIDs, now});
  const callbackHandler = selected
    ? createStandardPrivatePolicyHandler({getEffectiveConfiguration: graph.getEffectiveConfiguration, db,
      mayCommunicate, metadata, readCallbackToken: credentials.readCallbackToken, now})
    : async () => new Response('{}', {status: 503});
  const listener = createStandardPrivatePolicyListener({handleRequest: callbackHandler});
  const ownership = createOwnedHistoryMetadataReaders({getEffectiveConfiguration: graph.getEffectiveConfiguration,
    db, metadata, now});
  const policyRuntime = createStandardPolicyRuntime({standardConfigured: selected, guard,
    getEffectiveConfiguration: graph.getEffectiveConfiguration, sessions: graph.gatewaySessions,
    db, mayCommunicate, verifyRoom: metadata.verifyRoom, ...ownership, now});
  actualReaders = createActualStandardRuntimeReaders({getEffectiveConfiguration: graph.getEffectiveConfiguration,
    application, policyRuntime, privatePolicyListener: listener, callbackHandler, guard, now});

  const normalLoader = createStandardDeploymentLoader(selectedEnvironment, {now});
  const getNormalDeployment = async () => {
    if (policyRuntime.mode !== 'configured') return null;
    const deployment = await normalLoader();
    return deployment ? {...deployment, matrixFetcher: graph.matrixFetcher, formerProvisionerIDs} : null;
  };
  const revocationCheck = graph.createRevocationMiddleware();
  const authenticateStandard = (req, res, next) => {
    try {
      const work = authenticate(req, res, error => {
        if (error) {next(error); return;}
        try {Promise.resolve(revocationCheck(req, res, next)).catch(next);} catch (failure) {next(failure);}
      });
      Promise.resolve(work).catch(next);
    } catch (error) {next(error);}
  };
  return Object.freeze({
    mode: policyRuntime.mode, mutations: policyRuntime.mutations, matrixMiddleware: policyRuntime.middleware,
    sessionRouter: graph.createHTTPRouter({Router, authenticate}),
    provisioningRouter: graph.createProvisioningHTTPRouter({Router, authenticate}),
    roomRouter: graph.createRoomHTTPRouter({Router, authenticate}),
    authenticateStandard, getNormalDeployment,
    revokeStandardOwnerSessions: graph.revokeOwnerSessions,
    startPrivatePolicyListener: () => listener.start(), closePrivatePolicyListener: () => listener.close(),
    // Internal evidence reader; it grants no account/request authority itself.
    readRuntimeCapability: () => actualReaders.readRuntimeCapability(),
    readEnforcementReadiness: input => actualReaders.readEnforcementReadiness(input),
  });
}
module.exports = {createStandard181Runtime};
