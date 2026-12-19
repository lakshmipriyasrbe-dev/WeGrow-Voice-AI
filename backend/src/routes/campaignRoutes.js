const express = require('express');
const {
  getStaffOptions,
  getCampaigns,
  getCampaign,
  postCampaign,
  patchCampaign,
  activateCampaign,
  pauseCampaign,
  resumeCampaign,
  completeCampaign,
  cancelCampaign,
  getCampaignLeads,
  postCampaignLeadSelectionPreview,
  postCampaignLeadSelection,
  deleteCampaignLead,
} = require('../controllers/campaignController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const {
  requireRole,
  requirePermission,
  requireAnyPermission,
} = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

// Staff assignment lookup (Admin only, must come before /:id)
router.get(
  '/staff-options',
  requireRole(ROLES.ADMIN),
  requireAnyPermission(PERMISSIONS.CAMPAIGNS_CREATE, PERMISSIONS.CAMPAIGNS_UPDATE),
  getStaffOptions
);

// Campaign CRUD
router.get('/', requirePermission(PERMISSIONS.CAMPAIGNS_READ), getCampaigns);
router.post(
  '/',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_CREATE),
  postCampaign
);
router.get('/:id', requirePermission(PERMISSIONS.CAMPAIGNS_READ), getCampaign);
router.patch(
  '/:id',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  patchCampaign
);

// Lifecycle transitions (Admin only)
router.post(
  '/:id/activate',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  activateCampaign
);
router.post(
  '/:id/pause',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  pauseCampaign
);
router.post(
  '/:id/resume',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  resumeCampaign
);
router.post(
  '/:id/complete',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  completeCampaign
);
router.post(
  '/:id/cancel',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  cancelCampaign
);

// Campaign lead viewing & selection
router.get(
  '/:id/leads',
  requirePermission(PERMISSIONS.CAMPAIGNS_READ, PERMISSIONS.LEADS_READ),
  getCampaignLeads
);
router.post(
  '/:id/leads/preview',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  postCampaignLeadSelectionPreview
);
router.post(
  '/:id/leads',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  postCampaignLeadSelection
);
router.delete(
  '/:id/leads/:leadId',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CAMPAIGNS_UPDATE),
  deleteCampaignLead
);

module.exports = router;
