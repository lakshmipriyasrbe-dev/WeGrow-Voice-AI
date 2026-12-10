const express = require('express');
const { getOverview } = require('../controllers/dashboardController');
const { authenticate } = require('../middleware/authMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.get(
  '/overview',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.DASHBOARD_READ),
  getOverview
);

module.exports = router;
