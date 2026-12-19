const express = require('express');
const {
  getKnowledgeSeriesList,
  getKnowledgeSeries,
  postKnowledgeSeries,
  postKnowledgeRevision,
  getKnowledgeList,
  getKnowledgeVersion,
  patchKnowledgeDraft,
  postApproveKnowledge,
  postArchiveKnowledge,
  postRecoverKnowledgeSeries,
  postRecoverKnowledgeVersion,
} = require('../controllers/knowledgeController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

// Knowledge Series & Version History
router.get('/series', requirePermission(PERMISSIONS.KNOWLEDGE_READ), getKnowledgeSeriesList);
router.post(
  '/series',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_CREATE),
  postKnowledgeSeries
);
router.get(
  '/series/:seriesId',
  requirePermission(PERMISSIONS.KNOWLEDGE_READ),
  getKnowledgeSeries
);
router.post(
  '/series/:seriesId/revisions',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_CREATE),
  postKnowledgeRevision
);
router.post(
  '/series/:seriesId/recover',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_UPDATE),
  postRecoverKnowledgeSeries
);

// KnowledgeBase Version CRUD & Lifecycle
router.get('/', requirePermission(PERMISSIONS.KNOWLEDGE_READ), getKnowledgeList);
router.get('/:id', requirePermission(PERMISSIONS.KNOWLEDGE_READ), getKnowledgeVersion);
router.patch(
  '/:id',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_UPDATE),
  patchKnowledgeDraft
);
router.post(
  '/:id/approve',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_UPDATE),
  postApproveKnowledge
);
router.post(
  '/:id/archive',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_UPDATE),
  postArchiveKnowledge
);
router.post(
  '/:id/recover',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.KNOWLEDGE_UPDATE),
  postRecoverKnowledgeVersion
);

module.exports = router;
