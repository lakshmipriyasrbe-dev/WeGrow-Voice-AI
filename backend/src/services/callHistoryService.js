const mongoose = require('mongoose');
const CallSession = require('../models/CallSession');
const CallAttempt = require('../models/CallAttempt');
const ConversationTurn = require('../models/ConversationTurn');
const Campaign = require('../models/Campaign');
const CampaignLead = require('../models/CampaignLead');
const Lead = require('../models/Lead');
const AiAgent = require('../models/AiAgent');
const { ROLES, PERMISSIONS } = require('../config/permissions');
const { recordAuditLog } = require('./auditService');
const { CallingError } = require('../utils/callingCompliance');
const {
  maskMobileNumber,
  redactPiiFromText,
  sanitizeCallingLogDetails,
} = require('../utils/callingPrivacy');
const {
  listCallsQuerySchema,
  updateCallFollowUpSchema,
} = require('../validators/callingValidator');

function parseOrThrow(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    throw new CallingError(firstIssue?.message || 'Invalid calling request parameters.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: sanitizeCallingLogDetails(result.error.issues),
    });
  }
  return result.data;
}

function validateObjectIdOrThrow(rawId, fieldName = 'callSessionId') {
  if (!rawId || !mongoose.isValidObjectId(String(rawId))) {
    throw new CallingError(`Invalid ${fieldName}.`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertCallHistoryPermission(actor, permission, auditAction, resourceId = null, req = null) {
  const perms = Array.isArray(actor?.permissions) ? actor.permissions : [];
  const allowed =
    Boolean(actor) &&
    actor.isActive !== false &&
    perms.includes(permission) &&
    (actor.role === ROLES.ADMIN || actor.role === ROLES.STAFF);

  if (!allowed) {
    void recordAuditLog({
      req,
      actor: actor || null,
      action: auditAction,
      resourceType: 'call_session',
      resourceId: resourceId || null,
      status: 'failure',
      details: { reasonCode: 'FORBIDDEN', requiredPermission: permission },
    }).catch(() => {});
    throw new CallingError(`Forbidden: ${permission} permission is required.`, {
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  }
}

function isStaffAssignedToCampaign(campaignDoc, actorId) {
  return Boolean(
    campaignDoc &&
      Array.isArray(campaignDoc.assignedStaff) &&
      campaignDoc.assignedStaff.some((staffId) => String(staffId) === String(actorId))
  );
}

/**
 * Formats a CallSession strictly to the Contract Section 2A CallSessionSummary shape.
 * Explicitly omits hashes, lease tokens, payload digests, and raw contact data.
 */
function formatCallSessionSummary({ sessionDoc, campaignDoc = null, leadDoc = null, agentDoc = null }) {
  if (!sessionDoc) return null;
  const plain = typeof sessionDoc.toJSON === 'function' ? sessionDoc.toJSON() : { ...sessionDoc };
  const resolvedMasked =
    plain.maskedMobile && plain.maskedMobile !== '—'
      ? plain.maskedMobile
      : maskMobileNumber(leadDoc?.normalizedMobile || '');

  return {
    _id: plain._id,
    callQueueId: plain.callQueueId,
    campaignId: plain.campaignId,
    campaignName: campaignDoc?.name || '—',
    leadId: plain.leadId,
    studentName: leadDoc?.studentName || '—',
    maskedMobile: resolvedMasked,
    agentId: plain.agentId,
    agentName: agentDoc?.name || '—',
    agentVersion: plain.agentVersion,
    attemptNumber: plain.attemptNumber,
    direction: plain.direction || 'outbound',
    executionMode: plain.executionMode,
    telephonyProvider: plain.telephonyProvider || '',
    telephonyState: plain.telephonyState || 'not_applicable',
    status: plain.status,
    outcome: plain.outcome,
    conversationStage: plain.conversationStage || 'greeting',
    conversationLanguage: plain.conversationLanguage || 'ta-en',
    simulatedTurnCount: plain.simulatedTurnCount ?? 0,
    requiresHumanHandover: Boolean(plain.requiresHumanHandover),
    handoverReason: redactPiiFromText(plain.handoverReason || '').trim(),
    optOutDetected: Boolean(plain.optOutDetected),
    ambiguousRefusalDetected: Boolean(plain.ambiguousRefusalDetected),
    followUpStatus: plain.followUpStatus || 'pending',
    followUpNotes: redactPiiFromText(plain.followUpNotes || '').trim(),
    followUpUpdatedAt: plain.followUpUpdatedAt || null,
    durationSeconds: plain.durationSeconds ?? null,
    hangupCause: plain.hangupCause || '',
    failureCode: plain.failureCode || '',
    isSimulated: Boolean(plain.isSimulated),
    liveCallingEnabled: false,
    recordingEnabled: false,
    startedAt: plain.startedAt || null,
    answeredAt: plain.answeredAt || null,
    endedAt: plain.endedAt || null,
    createdAt: plain.createdAt || null,
  };
}

function sanitizeAttemptSummary(attemptDoc, { viewerRole = ROLES.STAFF } = {}) {
  const plain = typeof attemptDoc.toJSON === 'function' ? attemptDoc.toJSON() : { ...attemptDoc };
  delete plain.dialedMobileHash;
  if (plain.eligibilityDecision && typeof plain.eligibilityDecision === 'object') {
    plain.eligibilityDecision = { ...plain.eligibilityDecision };
    delete plain.eligibilityDecision.decisionHash;
  }
  if (plain.failureReason) {
    plain.failureReason = redactPiiFromText(plain.failureReason).trim();
  }
  if (viewerRole !== ROLES.ADMIN && plain.consentSnapshot && typeof plain.consentSnapshot === 'object') {
    plain.consentSnapshot = {
      consentStatus: plain.consentSnapshot.consentStatus || 'unknown',
    };
  }
  return plain;
}

/**
 * Lists paginated CallSessions with strict server-side Staff campaign isolation,
 * bounded escaped search within authorized scope, and zero raw PII exposure.
 */
async function listCallSessions({ actor, query = {}, req = null } = {}) {
  assertCallHistoryPermission(actor, PERMISSIONS.CALLS_READ, 'CALL_HISTORY_READ_DENIED', null, req);

  const parsed = parseOrThrow(listCallsQuerySchema, query);
  const filter = {};

  let staffAssignedCampaignIds = null;
  if (actor.role === ROLES.STAFF) {
    staffAssignedCampaignIds = await Campaign.find({ assignedStaff: actor._id })
      .distinct('_id');

    if (parsed.campaignId) {
      const assignedSet = new Set(staffAssignedCampaignIds.map((id) => String(id)));
      if (!assignedSet.has(String(parsed.campaignId))) {
        await recordAuditLog({
          req,
          actor,
          action: 'CALL_SESSION_READ_ACCESS_DENIED',
          resourceType: 'campaign',
          resourceId: parsed.campaignId,
          status: 'failure',
          details: { campaignId: parsed.campaignId, reasonCode: 'STAFF_NOT_ASSIGNED' },
        }).catch(() => {});
        throw new CallingError('Forbidden: Staff is not assigned to this campaign.', {
          statusCode: 403,
          code: 'FORBIDDEN',
        });
      }
      filter.campaignId = parsed.campaignId;
    } else {
      if (staffAssignedCampaignIds.length === 0) {
        return {
          items: [],
          pagination: {
            page: parsed.page,
            limit: parsed.limit,
            total: 0,
            pages: 1,
          },
        };
      }
      filter.campaignId = { $in: staffAssignedCampaignIds };
    }
  } else if (parsed.campaignId) {
    filter.campaignId = parsed.campaignId;
  }

  if (parsed.leadId) filter.leadId = parsed.leadId;
  if (parsed.agentId) filter.agentId = parsed.agentId;
  if (parsed.status) filter.status = parsed.status;
  if (parsed.telephonyState) filter.telephonyState = parsed.telephonyState;
  if (parsed.followUpStatus) filter.followUpStatus = parsed.followUpStatus;
  if (parsed.requiresHumanHandover !== undefined) {
    filter.requiresHumanHandover = parsed.requiresHumanHandover;
  }
  if (parsed.optOutDetected !== undefined) {
    filter.optOutDetected = parsed.optOutDetected;
  }

  if (parsed.dateFrom || parsed.dateTo) {
    filter.createdAt = {};
    if (parsed.dateFrom) filter.createdAt.$gte = parsed.dateFrom;
    if (parsed.dateTo) filter.createdAt.$lte = parsed.dateTo;
  }

  if (parsed.search) {
    const escaped = escapeRegex(parsed.search);
    const searchRegex = new RegExp(escaped, 'i');

    const campaignScopeFilter = { name: searchRegex };
    if (filter.campaignId) {
      campaignScopeFilter._id = filter.campaignId;
    }

    const matchedCampaignIds = await Campaign.find(campaignScopeFilter)
      .select('_id')
      .limit(200)
      .lean();

    let matchedLeadIds = [];
    if (actor.role === ROLES.STAFF || parsed.campaignId) {
      // Strictly resolve lead IDs from authorized campaign memberships — never query unscoped Leads
      const scopedLeadIds = await CampaignLead.distinct('leadId', {
        campaignId: filter.campaignId,
      });
      if (scopedLeadIds.length > 0) {
        matchedLeadIds = await Lead.find({
          _id: { $in: scopedLeadIds },
          studentName: searchRegex,
        })
          .select('_id')
          .limit(200)
          .lean();
      }
    } else {
      matchedLeadIds = await Lead.find({ studentName: searchRegex })
        .select('_id')
        .limit(200)
        .lean();
    }

    const searchOr = [{ maskedMobile: searchRegex }];
    if (matchedCampaignIds.length > 0) {
      searchOr.push({ campaignId: { $in: matchedCampaignIds.map((c) => c._id) } });
    }
    if (matchedLeadIds.length > 0) {
      searchOr.push({ leadId: { $in: matchedLeadIds.map((l) => l._id) } });
    }
    filter.$or = searchOr;
  }

  const skip = (parsed.page - 1) * parsed.limit;
  const [sessions, total] = await Promise.all([
    CallSession.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(parsed.limit)
      .lean(),
    CallSession.countDocuments(filter),
  ]);

  if (sessions.length === 0) {
    return {
      items: [],
      pagination: {
        page: parsed.page,
        limit: parsed.limit,
        total,
        pages: Math.ceil(total / parsed.limit) || 1,
      },
    };
  }

  const campaignIds = [...new Set(sessions.map((s) => String(s.campaignId)))];
  const leadIds = [...new Set(sessions.map((s) => String(s.leadId)))];
  const agentIds = [...new Set(sessions.map((s) => String(s.agentId)))];

  const [campaigns, leads, agents] = await Promise.all([
    Campaign.find({ _id: { $in: campaignIds } }).select('_id name').lean(),
    Lead.find({ _id: { $in: leadIds } }).select('_id studentName normalizedMobile').lean(),
    AiAgent.find({ _id: { $in: agentIds } }).select('_id name').lean(),
  ]);

  const campaignMap = new Map(campaigns.map((c) => [String(c._id), c]));
  const leadMap = new Map(leads.map((l) => [String(l._id), l]));
  const agentMap = new Map(agents.map((a) => [String(a._id), a]));

  const items = sessions.map((sessionDoc) =>
    formatCallSessionSummary({
      sessionDoc,
      campaignDoc: campaignMap.get(String(sessionDoc.campaignId)) || null,
      leadDoc: leadMap.get(String(sessionDoc.leadId)) || null,
      agentDoc: agentMap.get(String(sessionDoc.agentId)) || null,
    })
  );

  return {
    items,
    pagination: {
      page: parsed.page,
      limit: parsed.limit,
      total,
      pages: Math.ceil(total / parsed.limit) || 1,
    },
  };
}

/**
 * Returns full sanitized call detail including campaign, masked lead summary,
 * agent summary, attempts, and turnsCount, with server-side Staff campaign isolation.
 */
async function getCallSessionDetail({ actor, callSessionId, req = null } = {}) {
  assertCallHistoryPermission(
    actor,
    PERMISSIONS.CALLS_READ,
    'CALL_SESSION_READ_ACCESS_DENIED',
    callSessionId,
    req
  );
  validateObjectIdOrThrow(callSessionId, 'callSessionId');

  const callSession = await CallSession.findById(callSessionId).lean();
  if (!callSession) {
    throw new CallingError('CallSession not found.', {
      statusCode: 404,
      code: 'CALL_SESSION_NOT_FOUND',
    });
  }

  const campaignDoc = await Campaign.findById(callSession.campaignId)
    .select('_id name status language startDateKey endDateKey assignedStaff')
    .lean();

  if (actor.role === ROLES.STAFF && !isStaffAssignedToCampaign(campaignDoc, actor._id)) {
    await recordAuditLog({
      req,
      actor,
      action: 'CALL_SESSION_READ_ACCESS_DENIED',
      resourceType: 'call_session',
      resourceId: callSession._id,
      status: 'failure',
      details: { campaignId: callSession.campaignId, reasonCode: 'STAFF_NOT_ASSIGNED' },
    }).catch(() => {});
    throw new CallingError('Forbidden: Staff is not assigned to this campaign.', {
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  }

  const [leadDoc, agentDoc, attemptDocs, turnsCount] = await Promise.all([
    Lead.findById(callSession.leadId)
      .select(
        '_id studentName normalizedMobile course qualification preferredLanguage status doNotCall consentStatus'
      )
      .lean(),
    AiAgent.findById(callSession.agentId)
      .select('_id name roleTitle primaryLanguage activeVersion')
      .lean(),
    CallAttempt.find({ callSessionId: callSession._id }).sort({ attemptNumber: 1 }),
    ConversationTurn.countDocuments({ callSessionId: callSession._id }),
  ]);

  const formattedSession = formatCallSessionSummary({
    sessionDoc: callSession,
    campaignDoc,
    leadDoc,
    agentDoc,
  });

  const maskedLeadSummary = leadDoc
    ? {
        _id: leadDoc._id,
        studentName: leadDoc.studentName,
        maskedMobile:
          formattedSession.maskedMobile || maskMobileNumber(leadDoc.normalizedMobile || ''),
        course: leadDoc.course || '',
        qualification: leadDoc.qualification || '',
        preferredLanguage: leadDoc.preferredLanguage || 'unknown',
        status: leadDoc.status,
        doNotCall: Boolean(leadDoc.doNotCall),
        consentStatus: leadDoc.consentStatus,
      }
    : null;

  const campaignSummary = campaignDoc
    ? {
        _id: campaignDoc._id,
        name: campaignDoc.name,
        status: campaignDoc.status,
        language: campaignDoc.language,
        startDateKey: campaignDoc.startDateKey,
        endDateKey: campaignDoc.endDateKey,
      }
    : null;

  const agentSummary = agentDoc
    ? {
        _id: agentDoc._id,
        name: agentDoc.name,
        roleTitle: agentDoc.roleTitle || '',
        primaryLanguage: agentDoc.primaryLanguage,
        activeVersion: agentDoc.activeVersion ?? null,
      }
    : null;

  return {
    callSession: formattedSession,
    campaign: campaignSummary,
    lead: maskedLeadSummary,
    agent: agentSummary,
    attempts: attemptDocs.map((attemptDoc) =>
      sanitizeAttemptSummary(attemptDoc, { viewerRole: actor?.role })
    ),
    turnsCount,
  };
}

/**
 * Updates per-call follow-up tracking strictly on CallSession without mutating
 * Lead, Campaign, CallQueue, or telephony/turn eligibility state.
 */
async function updateCallSessionFollowUp({
  actor,
  callSessionId,
  payload = {},
  now = new Date(),
  req = null,
} = {}) {
  assertCallHistoryPermission(
    actor,
    PERMISSIONS.FOLLOWUPS_UPDATE,
    'CALL_FOLLOWUP_UPDATE_DENIED',
    callSessionId,
    req
  );
  validateObjectIdOrThrow(callSessionId, 'callSessionId');

  const input = parseOrThrow(updateCallFollowUpSchema, payload);
  const existingSession = await CallSession.findById(callSessionId);
  if (!existingSession) {
    throw new CallingError('CallSession not found.', {
      statusCode: 404,
      code: 'CALL_SESSION_NOT_FOUND',
    });
  }

  const campaignDoc = await Campaign.findById(existingSession.campaignId)
    .select('_id name assignedStaff')
    .lean();

  if (actor.role === ROLES.STAFF && !isStaffAssignedToCampaign(campaignDoc, actor._id)) {
    await recordAuditLog({
      req,
      actor,
      action: 'CALL_FOLLOWUP_UPDATE_DENIED',
      resourceType: 'call_session',
      resourceId: existingSession._id,
      status: 'failure',
      details: { campaignId: existingSession.campaignId, reasonCode: 'STAFF_NOT_ASSIGNED' },
    }).catch(() => {});
    throw new CallingError('Forbidden: Staff is not assigned to this campaign.', {
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  }

  const previousFollowUpStatus = existingSession.followUpStatus || 'pending';
  const updateSet = {
    followUpStatus: input.followUpStatus,
    followUpUpdatedBy: actor._id,
    followUpUpdatedAt: now,
  };
  if (input.followUpNotes !== undefined) {
    updateSet.followUpNotes = redactPiiFromText(input.followUpNotes).trim().slice(0, 600);
  }

  const updatedSession = await CallSession.findByIdAndUpdate(
    existingSession._id,
    { $set: updateSet },
    { new: true, runValidators: true }
  );

  const [leadDoc, agentDoc] = await Promise.all([
    Lead.findById(updatedSession.leadId).select('_id studentName normalizedMobile').lean(),
    AiAgent.findById(updatedSession.agentId).select('_id name').lean(),
  ]);

  await recordAuditLog({
    req,
    actor,
    action: 'CALL_FOLLOWUP_UPDATED',
    resourceType: 'call_session',
    resourceId: updatedSession._id,
    status: 'success',
    details: sanitizeCallingLogDetails({
      campaignId: updatedSession.campaignId,
      leadId: updatedSession.leadId,
      previousFollowUpStatus,
      followUpStatus: updatedSession.followUpStatus,
      hasNotes: Boolean(updatedSession.followUpNotes),
      maskedMobile: updatedSession.maskedMobile,
    }),
  });

  return {
    callSession: formatCallSessionSummary({
      sessionDoc: updatedSession,
      campaignDoc,
      leadDoc,
      agentDoc,
    }),
  };
}

module.exports = {
  formatCallSessionSummary,
  listCallSessions,
  getCallSessionDetail,
  updateCallSessionFollowUp,
};
