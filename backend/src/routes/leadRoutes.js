const express = require('express');
const {
  downloadTemplate,
  previewImport,
  confirmImport,
  getUploads,
  getLeads,
  getLead,
  postLead,
  patchLead,
  postLeadOptOut,
} = require('../controllers/leadController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { createLeadUploadMiddleware } = require('../middleware/uploadMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();
const uploadSingleLeadFile = createLeadUploadMiddleware();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

// Template & upload history
router.get('/template', requirePermission(PERMISSIONS.LEADS_READ), downloadTemplate);
router.get('/uploads', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.LEADS_IMPORT), getUploads);

// Import preview & confirmation (Admin only; RBAC runs before disk upload)
router.post(
  '/import/preview',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.LEADS_IMPORT),
  uploadSingleLeadFile,
  previewImport
);
router.post(
  '/import/confirm',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.LEADS_IMPORT),
  confirmImport
);

// Lead CRUD & Opt-Out
router.get('/', requirePermission(PERMISSIONS.LEADS_READ), getLeads);
router.post('/', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.LEADS_CREATE), postLead);
router.get('/:id', requirePermission(PERMISSIONS.LEADS_READ), getLead);
router.patch('/:id', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.LEADS_UPDATE), patchLead);
router.post('/:id/opt-out', requirePermission(PERMISSIONS.LEADS_OPT_OUT), postLeadOptOut);

module.exports = router;
