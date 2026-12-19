const { ROLES } = require('../config/permissions');

const CAMPAIGN_MAX_BULK_SELECTION_LEADS = 10000;
const CAMPAIGN_SELECTION_BATCH_SIZE = 500;
const CAMPAIGN_INDIVIDUAL_MAX_IDS = 500;

const EXCLUSION_REASONS = Object.freeze({
  DO_NOT_CALL: 'do_not_call',
  OPTED_OUT: 'opted_out',
  INVALID: 'invalid',
  CONVERTED: 'converted',
});

/**
 * Evaluates a Lead record for two strictly distinct gates:
 * 1) Campaign eligibility (isCampaignEligible): excludes DNC, opted_out, invalid, converted leads.
 * 2) Future calling consent verification (hasVerifiedCallingConsent): requires consentStatus === 'granted'
 *    supported by consentSource + consentEvidenceRef. Unknown consent never authorizes outbound calling.
 */
function evaluateLeadCampaignEligibility(lead) {
  if (!lead || typeof lead !== 'object') {
    return {
      isCampaignEligible: false,
      exclusionReasons: ['invalid'],
      primaryExclusionReason: 'invalid',
      consentStatus: 'unknown',
      hasVerifiedCallingConsent: false,
      isAuthorizedForFutureCalling: false,
    };
  }

  const exclusionReasons = [];

  if (lead.doNotCall === true) {
    exclusionReasons.push(EXCLUSION_REASONS.DO_NOT_CALL);
  }
  if (lead.status === 'opted_out' || lead.consentStatus === 'opted_out') {
    exclusionReasons.push(EXCLUSION_REASONS.OPTED_OUT);
  }
  if (lead.status === 'invalid') {
    exclusionReasons.push(EXCLUSION_REASONS.INVALID);
  }
  if (lead.status === 'converted') {
    exclusionReasons.push(EXCLUSION_REASONS.CONVERTED);
  }

  const isCampaignEligible = exclusionReasons.length === 0;
  const primaryExclusionReason = exclusionReasons[0] || '';
  const consentStatus = lead.consentStatus || 'unknown';

  const hasConsentEvidence =
    Boolean(String(lead.consentSource || '').trim()) &&
    Boolean(String(lead.consentEvidenceRef || '').trim());

  const hasVerifiedCallingConsent =
    isCampaignEligible && consentStatus === 'granted' && hasConsentEvidence;

  return {
    isCampaignEligible,
    exclusionReasons,
    primaryExclusionReason,
    consentStatus,
    hasVerifiedCallingConsent,
    isAuthorizedForFutureCalling: isCampaignEligible && hasVerifiedCallingConsent,
  };
}

function summarizeLeadEligibilityAndConsent(leads = []) {
  const summary = {
    totalSelectedLeads: 0,
    eligibleLeads: 0,
    excludedLeads: 0,
    authorizedForFutureCallingCount: 0,
    exclusionBreakdown: {
      doNotCall: 0,
      optedOut: 0,
      invalid: 0,
      converted: 0,
    },
    consentBreakdown: {
      grantedWithEvidence: 0,
      grantedMissingEvidence: 0,
      unknown: 0,
      optedOut: 0,
    },
  };

  for (const lead of leads) {
    summary.totalSelectedLeads += 1;
    const evaluation = evaluateLeadCampaignEligibility(lead);

    if (evaluation.isCampaignEligible) {
      summary.eligibleLeads += 1;
    } else {
      summary.excludedLeads += 1;
      if (evaluation.exclusionReasons.includes(EXCLUSION_REASONS.DO_NOT_CALL)) {
        summary.exclusionBreakdown.doNotCall += 1;
      }
      if (evaluation.exclusionReasons.includes(EXCLUSION_REASONS.OPTED_OUT)) {
        summary.exclusionBreakdown.optedOut += 1;
      }
      if (evaluation.exclusionReasons.includes(EXCLUSION_REASONS.INVALID)) {
        summary.exclusionBreakdown.invalid += 1;
      }
      if (evaluation.exclusionReasons.includes(EXCLUSION_REASONS.CONVERTED)) {
        summary.exclusionBreakdown.converted += 1;
      }
    }

    if (evaluation.isAuthorizedForFutureCalling) {
      summary.authorizedForFutureCallingCount += 1;
    }

    if (evaluation.consentStatus === 'opted_out' || lead?.doNotCall || lead?.status === 'opted_out') {
      summary.consentBreakdown.optedOut += 1;
    } else if (evaluation.consentStatus === 'granted') {
      if (evaluation.hasVerifiedCallingConsent) {
        summary.consentBreakdown.grantedWithEvidence += 1;
      } else {
        summary.consentBreakdown.grantedMissingEvidence += 1;
      }
    } else {
      summary.consentBreakdown.unknown += 1;
    }
  }

  return summary;
}

function maskMobileNumber(mobile) {
  const value = String(mobile || '').trim();
  if (!value) return '—';
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) return '******';
  const last4 = digits.slice(-4);
  if (value.startsWith('+91') && digits.length >= 12) {
    return `+91XXXXXX${last4}`;
  }
  return `XXXXXX${last4}`;
}

/**
 * Server-side field projection for Campaign Lead APIs.
 * Assigned Staff only receive allowlisted fields with masked mobile numbers;
 * rawMobile, full normalizedMobile (for Staff), hasVerifiedCallingConsent (for Staff),
 * internal notes, and consent evidence refs are stripped.
 */
function projectCampaignLeadForRole({ membership, lead, viewerRole }) {
  const evaluation = evaluateLeadCampaignEligibility(lead);
  const base = {
    _id: membership?._id || null,
    campaignId: membership?.campaignId || null,
    leadId: lead?._id || membership?.leadId || null,
    studentName: lead?.studentName || '',
    maskedMobile: maskMobileNumber(lead?.normalizedMobile || lead?.rawMobile),
    course: lead?.course || '',
    qualification: lead?.qualification || '',
    preferredLanguage: lead?.preferredLanguage || 'unknown',
    status: lead?.status || 'invalid',
    doNotCall: Boolean(lead?.doNotCall),
    consentStatus: evaluation.consentStatus,
    isEligible: evaluation.isCampaignEligible,
    exclusionReasons: evaluation.exclusionReasons,
    selectionMode: membership?.selectionMode || 'individual',
    addedAt: membership?.createdAt || null,
  };

  if (viewerRole === ROLES.ADMIN) {
    return {
      ...base,
      normalizedMobile: lead?.normalizedMobile || '',
      hasVerifiedCallingConsent: evaluation.hasVerifiedCallingConsent,
    };
  }

  return base;
}

module.exports = {
  CAMPAIGN_MAX_BULK_SELECTION_LEADS,
  CAMPAIGN_SELECTION_BATCH_SIZE,
  CAMPAIGN_INDIVIDUAL_MAX_IDS,
  EXCLUSION_REASONS,
  evaluateLeadCampaignEligibility,
  summarizeLeadEligibilityAndConsent,
  maskMobileNumber,
  projectCampaignLeadForRole,
};
