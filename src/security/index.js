/**
 * Target security module exports (§4.2, §10).
 */
export { createAuth, isLocalRequest, isSecureRequest } from '../http/auth.js';
export { CAPABILITIES, isOwnerPrincipal, principalCapabilities, hasCapability } from './capabilities.js';
export { loadPrincipals, ensureRoots, OWNER, OWNER_ID, isCurrentPrincipal, revokedQueueGrant } from '../principals.js';
export { scopeRepo, scopedPath, canonicalPath, normPath, under, UPLOAD_DIR } from '../scope.js';
