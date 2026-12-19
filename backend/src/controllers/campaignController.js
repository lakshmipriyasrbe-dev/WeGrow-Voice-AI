const {
  listCampaignsQuerySchema,
  createCampaignSchema,
  updateCampaignSchema,
  activateCampaignSchema,
  cancelCampaignSchema,
  listCampaignLeadsQuerySchema,
  campaignLeadSelectionSchema,
} = require('../validators/campaignValidator');
const {
  listAssignableStaff,
  listCampaigns,
  getCampaignById,
  createCampaign,
  updateCampaign,
  transitionCampaignLifecycle,
  listCampaignLeads,
  previewCampaignLeadSelection,
  addLeadsToCampaign,
  removeLeadFromCampaign,
} = require('../services/campaignService');

async function getStaffOptions(_req, res, next) {
  try {
    const result = await listAssignableStaff();
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getCampaigns(req, res, next) {
  try {
    const query = listCampaignsQuerySchema.parse(req.query);
    const result = await listCampaigns({ query, actor: req.user });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getCampaign(req, res, next) {
  try {
    const result = await getCampaignById({
      campaignId: req.params.id,
      actor: req.user,
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postCampaign(req, res, next) {
  try {
    const parsed = createCampaignSchema.parse(req.body);
    const result = await createCampaign({
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(201).json({
      message: 'Campaign created successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function patchCampaign(req, res, next) {
  try {
    const parsed = updateCampaignSchema.parse(req.body);
    const result = await updateCampaign({
      campaignId: req.params.id,
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign updated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function activateCampaign(req, res, next) {
  try {
    const parsed = activateCampaignSchema.parse(req.body || {});
    const result = await transitionCampaignLifecycle({
      campaignId: req.params.id,
      allowedFromStatuses: ['draft'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_ACTIVATED',
      confirmEmpty: parsed.confirmEmpty,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign activated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function pauseCampaign(req, res, next) {
  try {
    const result = await transitionCampaignLifecycle({
      campaignId: req.params.id,
      allowedFromStatuses: ['active'],
      targetStatus: 'paused',
      auditAction: 'CAMPAIGN_PAUSED',
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign paused successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function resumeCampaign(req, res, next) {
  try {
    const result = await transitionCampaignLifecycle({
      campaignId: req.params.id,
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign resumed successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function completeCampaign(req, res, next) {
  try {
    const result = await transitionCampaignLifecycle({
      campaignId: req.params.id,
      allowedFromStatuses: ['active', 'paused'],
      targetStatus: 'completed',
      auditAction: 'CAMPAIGN_COMPLETED',
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign marked as completed.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function cancelCampaign(req, res, next) {
  try {
    const parsed = cancelCampaignSchema.parse(req.body || {});
    const result = await transitionCampaignLifecycle({
      campaignId: req.params.id,
      allowedFromStatuses: ['draft', 'active', 'paused'],
      targetStatus: 'cancelled',
      auditAction: 'CAMPAIGN_CANCELLED',
      reason: parsed.reason,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign cancelled successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getCampaignLeads(req, res, next) {
  try {
    const query = listCampaignLeadsQuerySchema.parse(req.query);
    const result = await listCampaignLeads({
      campaignId: req.params.id,
      query,
      actor: req.user,
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postCampaignLeadSelectionPreview(req, res, next) {
  try {
    const parsed = campaignLeadSelectionSchema.parse(req.body);
    const result = await previewCampaignLeadSelection({
      campaignId: req.params.id,
      data: parsed,
      actor: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postCampaignLeadSelection(req, res, next) {
  try {
    const parsed = campaignLeadSelectionSchema.parse(req.body);
    const result = await addLeadsToCampaign({
      campaignId: req.params.id,
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Campaign lead selection processed successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function deleteCampaignLead(req, res, next) {
  try {
    const result = await removeLeadFromCampaign({
      campaignId: req.params.id,
      leadId: req.params.leadId,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Lead removed from campaign successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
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
};
