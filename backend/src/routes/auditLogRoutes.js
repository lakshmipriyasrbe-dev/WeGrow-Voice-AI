const express = require('express');
const { getAuditLogs } = require('../controllers/auditLogController');
const { authenticate } = require('../middleware/authMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.get(
  '/',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.AUDIT_LOGS_READ),
  getAuditLogs
);

module.exports = router;
