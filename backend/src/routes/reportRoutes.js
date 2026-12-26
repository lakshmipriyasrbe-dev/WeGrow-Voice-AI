const express = require('express');
const { getOverview, exportReport } = require('../controllers/reportController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

router.get(
  '/overview',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.REPORTS_READ),
  getOverview
);

router.get(
  '/export',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.REPORTS_EXPORT),
  exportReport
);

module.exports = router;
