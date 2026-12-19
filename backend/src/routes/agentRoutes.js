const express = require('express');
const {
  getAgents,
  getAgent,
  postAgent,
  patchAgent,
  postActivateAgent,
  postDeactivateAgent,
  postArchiveAgent,
  getVersions,
  postRecoverAgent,
  postTestPreview,
} = require('../controllers/agentController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

// AI Agent CRUD & Read
router.get('/', requirePermission(PERMISSIONS.AGENTS_READ), getAgents);
router.post(
  '/',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_CREATE),
  postAgent
);
router.get('/:id', requirePermission(PERMISSIONS.AGENTS_READ), getAgent);
router.patch(
  '/:id',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_UPDATE),
  patchAgent
);

// AI Agent Lifecycle & Recovery (Admin only)
router.post(
  '/:id/activate',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_UPDATE),
  postActivateAgent
);
router.post(
  '/:id/deactivate',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_UPDATE),
  postDeactivateAgent
);
router.post(
  '/:id/archive',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_UPDATE),
  postArchiveAgent
);
router.post(
  '/:id/recover',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_UPDATE),
  postRecoverAgent
);

// AI Agent Version History & Deterministic Test Preview (Admin only)
router.get(
  '/:id/versions',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_READ),
  getVersions
);
router.post(
  '/:id/test-preview',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AGENTS_TEST),
  postTestPreview
);

module.exports = router;
