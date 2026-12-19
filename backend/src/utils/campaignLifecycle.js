const {
  evaluateCampaignScheduleForActivation,
  evaluateCampaignScheduleForResume,
} = require('./campaignSchedule');

const CAMPAIGN_LANGUAGES = Object.freeze(['ta', 'en', 'ta-en']);

const CAMPAIGN_STATUSES = Object.freeze([
  'draft',
  'active',
  'paused',
  'completed',
  'cancelled',
]);

const TERMINAL_CAMPAIGN_STATUSES = Object.freeze(['completed', 'cancelled']);

const CAMPAIGN_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['active', 'cancelled']),
  active: Object.freeze(['paused', 'completed', 'cancelled']),
  paused: Object.freeze(['active', 'completed', 'cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

function isValidCampaignStatus(status) {
  return CAMPAIGN_STATUSES.includes(status);
}

function isTerminalCampaignStatus(status) {
  return TERMINAL_CAMPAIGN_STATUSES.includes(status);
}

function isEditableCampaignStatus(status) {
  return isValidCampaignStatus(status) && !isTerminalCampaignStatus(status);
}

function getAllowedNextStatuses(currentStatus) {
  return CAMPAIGN_TRANSITIONS[currentStatus] || [];
}

function canTransitionCampaignStatus(fromStatus, toStatus) {
  if (!isValidCampaignStatus(fromStatus) || !isValidCampaignStatus(toStatus)) {
    return false;
  }
  return getAllowedNextStatuses(fromStatus).includes(toStatus);
}

/**
 * Validates lifecycle status transition preconditions including schedule date bounds
 * and explicit zero-eligible-lead confirmation on activation.
 */
function validateCampaignStatusTransition({
  campaign,
  targetStatus,
  eligibleLeadsCount = null,
  confirmEmpty = false,
  now = new Date(),
}) {
  if (!campaign || !isValidCampaignStatus(campaign.status)) {
    return { valid: false, statusCode: 400, message: 'Invalid current campaign status.' };
  }

  if (!isValidCampaignStatus(targetStatus)) {
    return { valid: false, statusCode: 400, message: `Invalid target campaign status: ${targetStatus}` };
  }

  if (!canTransitionCampaignStatus(campaign.status, targetStatus)) {
    return {
      valid: false,
      statusCode: 409,
      message: `Cannot transition campaign from "${campaign.status}" to "${targetStatus}".`,
    };
  }

  if (targetStatus === 'active' && campaign.status === 'draft') {
    const scheduleCheck = evaluateCampaignScheduleForActivation(campaign, now);
    if (!scheduleCheck.allowed) {
      return {
        valid: false,
        statusCode: 400,
        code: scheduleCheck.code,
        message: scheduleCheck.message,
      };
    }

    if (typeof eligibleLeadsCount === 'number' && eligibleLeadsCount === 0 && confirmEmpty !== true) {
      return {
        valid: false,
        statusCode: 400,
        code: 'CONFIRM_EMPTY_REQUIRED',
        message:
          'Campaign currently has 0 eligible leads. Explicit confirmation (confirmEmpty: true) is required before activation.',
      };
    }
  }

  if (targetStatus === 'active' && campaign.status === 'paused') {
    const resumeCheck = evaluateCampaignScheduleForResume(campaign, now);
    if (!resumeCheck.allowed) {
      return {
        valid: false,
        statusCode: 400,
        code: resumeCheck.code,
        message: resumeCheck.message,
      };
    }
  }

  return {
    valid: true,
    statusCode: 200,
    code: null,
    message: null,
  };
}

module.exports = {
  CAMPAIGN_LANGUAGES,
  CAMPAIGN_STATUSES,
  TERMINAL_CAMPAIGN_STATUSES,
  CAMPAIGN_TRANSITIONS,
  isValidCampaignStatus,
  isTerminalCampaignStatus,
  isEditableCampaignStatus,
  getAllowedNextStatuses,
  canTransitionCampaignStatus,
  validateCampaignStatusTransition,
};
