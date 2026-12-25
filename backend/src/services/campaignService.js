const mongoose = require('mongoose');
const Campaign = require('../models/Campaign');
const CampaignLead = require('../models/CampaignLead');
const CallSession = require('../models/CallSession');
const Lead = require('../models/Lead');
const User = require('../models/User');
const { ROLES, PERMISSIONS } = require('../config/permissions');
const { recordAuditLog } = require('./auditService');
const { getCampaignCallMetricsMap } = require('./callAnalyticsService');
const { LIVE_CALLING_ENABLED } = require('../utils/callingCompliance');
const { isWriteConflictError, runInMongoTransaction } = require('../utils/mongoTransaction');
const {
  propagateCampaignStopInTx,
  flushPendingProviderTerminations,
} = require('./callingComplianceService');
const { validateCampaignSchedule } = require('../utils/campaignSchedule');
const {
  TERMINAL_CAMPAIGN_STATUSES,
  validateCampaignStatusTransition,
} = require('../utils/campaignLifecycle');
const {
  CAMPAIGN_MAX_BULK_SELECTION_LEADS,
  CAMPAIGN_SELECTION_BATCH_SIZE,
  evaluateLeadCampaignEligibility,
  summarizeLeadEligibilityAndConsent,
  projectCampaignLeadForRole,
} = require('../utils/campaignEligibility');

function createHttpError(statusCode, message, { code, extra } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (extra) err.extra = extra;
  return err;
}

function assertValidObjectId(id, label = 'identifier') {
  if (!mongoose.isValidObjectId(id)) {
    throw createHttpError(400, `Invalid ${label}.`);
  }
}

function escapeRegex(value) {
  return String(value).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDefaultLiveCallMetrics() {
  return {
    available: true,
    isSimulatedOnly: !LIVE_CALLING_ENABLED,
    requiredModule: 'Calling & Telephony',
    totalCalls: 0,
    completedCalls: 0,
    remainingCalls: 0,
    totalQueueItems: 0,
    failedQueueCalls: 0,
    cancelledQueueCalls: 0,
    totalAttempts: 0,
    connectedCalls: 0,
    eligibleTelephonySessions: 0,
    connectionRatePct: 0,
    dryRunCalls: 0,
    noAnswerCalls: 0,
    busyCalls: 0,
    rejectedCalls: 0,
    failedOrInterruptedCalls: 0,
    handoverCount: 0,
    optOutCount: 0,
    avgDurationSec: null,
    durationSampleCount: 0,
  };
}

/**
 * Computes eligibility and consent breakdowns in bounded cursor batches of 500 rows
 * across one or more campaignIds so large campaigns do not buffer unbounded docs in memory.
 */
async function summarizeCampaignsMembership(campaignIds = []) {
  const map = new Map();
  for (const id of campaignIds) {
    map.set(String(id), []);
  }
  if (campaignIds.length === 0) {
    return map;
  }

  const leadsByCampaign = new Map();
  for (const id of campaignIds) {
    leadsByCampaign.set(String(id), []);
  }

  // Stream CampaignLead docs in bounded chunks and resolve Lead records in batches
  const cursor = CampaignLead.find({ campaignId: { $in: campaignIds } })
    .select('campaignId leadId')
    .lean()
    .cursor({ batchSize: CAMPAIGN_SELECTION_BATCH_SIZE });

  let chunk = [];
  const flushChunk = async () => {
    if (chunk.length === 0) return;
    const leadIds = chunk.map((item) => item.leadId);
    const leads = await Lead.find({ _id: { $in: leadIds } })
      .select('status doNotCall consentStatus consentSource consentEvidenceRef')
      .lean();
    const leadMap = new Map(leads.map((lead) => [String(lead._id), lead]));

    for (const item of chunk) {
      const key = String(item.campaignId);
      const list = leadsByCampaign.get(key);
      if (!list) continue;
      list.push(leadMap.get(String(item.leadId)) || null);
    }
    chunk = [];
  };

  for await (const doc of cursor) {
    chunk.push(doc);
    if (chunk.length >= CAMPAIGN_SELECTION_BATCH_SIZE) {
      await flushChunk();
    }
  }
  await flushChunk();

  const summaryMap = new Map();
  for (const [key, leadDocs] of leadsByCampaign.entries()) {
    summaryMap.set(key, summarizeLeadEligibilityAndConsent(leadDocs));
  }
  return summaryMap;
}

async function getSingleCampaignAnalytics(campaign) {
  const [summaryMap, callMetricsMap] = await Promise.all([
    summarizeCampaignsMembership([campaign._id]),
    getCampaignCallMetricsMap([campaign._id]),
  ]);
  const summary = summaryMap.get(String(campaign._id)) || summarizeLeadEligibilityAndConsent([]);
  const callMetrics = callMetricsMap.get(String(campaign._id)) || buildDefaultLiveCallMetrics();
  return {
    ...summary,
    assignedStaffCount: Array.isArray(campaign.assignedStaff) ? campaign.assignedStaff.length : 0,
    status: campaign.status,
    callMetrics,
  };
}

async function assertCampaignReadAccess({ campaign, actor, req }) {
  if (actor.role === ROLES.ADMIN) {
    return;
  }

  const assignedIds = (campaign.assignedStaff || []).map((entry) =>
    String(entry && entry._id ? entry._id : entry)
  );
  if (!assignedIds.includes(String(actor._id))) {
    await recordAuditLog({
      req,
      actor,
      action: 'ACCESS_DENIED',
      resourceType: 'rbac',
      resourceId: String(campaign._id),
      status: 'failure',
      details: {
        path: req ? req.originalUrl : '/api/campaigns',
        reason: 'staff_not_assigned_to_campaign',
      },
    });
    throw createHttpError(403, 'Forbidden: you are not assigned to this campaign.');
  }
}

async function validateAndNormalizeAssignedStaff(staffIds = []) {
  const uniqueIds = [...new Set((staffIds || []).map((id) => String(id).trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return [];
  }

  for (const id of uniqueIds) {
    assertValidObjectId(id, 'assignedStaff user ID');
  }

  const users = await User.find({ _id: { $in: uniqueIds } })
    .select('_id role isActive permissions')
    .lean();

  if (users.length !== uniqueIds.length) {
    throw createHttpError(400, 'One or more assigned Staff user accounts were not found.');
  }

  for (const staff of users) {
    if (staff.role !== ROLES.STAFF) {
      throw createHttpError(400, 'Only Staff user accounts can be assigned to campaigns.');
    }
    if (!staff.isActive) {
      throw createHttpError(400, 'Inactive Staff accounts cannot be assigned to campaigns.');
    }
    const permSet = new Set(staff.permissions || []);
    if (!permSet.has(PERMISSIONS.CAMPAIGNS_READ)) {
      throw createHttpError(
        400,
        'Assigned Staff accounts must have the campaigns:read permission.'
      );
    }
  }

  return uniqueIds.map((id) => new mongoose.Types.ObjectId(id));
}

async function listAssignableStaff() {
  const staff = await User.find({
    role: ROLES.STAFF,
    isActive: true,
    permissions: PERMISSIONS.CAMPAIGNS_READ,
  })
    .select('_id name email permissions isActive')
    .sort({ name: 1 })
    .lean();

  return { items: staff };
}

async function listCampaigns({ query, actor }) {
  const { page = 1, limit = 20, search, status, language } = query;
  const filter = {};

  if (actor.role !== ROLES.ADMIN) {
    filter.assignedStaff = actor._id;
  }
  if (status) filter.status = status;
  if (language) filter.language = language;
  if (search) {
    const escaped = escapeRegex(search);
    filter.$or = [
      { name: { $regex: escaped, $options: 'i' } },
      { objective: { $regex: escaped, $options: 'i' } },
    ];
  }

  const [campaigns, total] = await Promise.all([
    Campaign.find(filter)
      .populate('assignedStaff', '_id name email isActive')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Campaign.countDocuments(filter),
  ]);

  const campaignIds = campaigns.map((c) => c._id);
  const [summaryMap, callMetricsMap] = await Promise.all([
    summarizeCampaignsMembership(campaignIds),
    getCampaignCallMetricsMap(campaignIds),
  ]);

  const items = campaigns.map((campaign) => {
    const key = String(campaign._id);
    const summary = summaryMap.get(key) || summarizeLeadEligibilityAndConsent([]);
    const callMetrics = callMetricsMap.get(key) || buildDefaultLiveCallMetrics();
    return {
      ...campaign,
      analytics: {
        ...summary,
        assignedStaffCount: Array.isArray(campaign.assignedStaff)
          ? campaign.assignedStaff.length
          : 0,
        status: campaign.status,
        callMetrics,
      },
    };
  });

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

async function getCampaignById({ campaignId, actor, req }) {
  assertValidObjectId(campaignId, 'campaign ID');

  const campaign = await Campaign.findById(campaignId)
    .populate('assignedStaff', '_id name email isActive')
    .populate('createdBy', '_id name email')
    .populate('updatedBy', '_id name email')
    .lean();

  if (!campaign) {
    throw createHttpError(404, 'Campaign not found.');
  }

  await assertCampaignReadAccess({ campaign, actor, req });

  const analytics = await getSingleCampaignAnalytics(campaign);
  return {
    campaign,
    analytics,
  };
}

async function createCampaign({ data, actor, req }) {
  const normalizedStaff = await validateAndNormalizeAssignedStaff(data.assignedStaff || []);
  const normalizedSchedule = validateCampaignSchedule({
    startDate: data.startDate,
    endDate: data.endDate,
    callingWindow: data.callingWindow,
  });

  const created = await Campaign.create({
    name: data.name,
    description: data.description || '',
    objective: data.objective,
    language: data.language,
    startDate: normalizedSchedule.startDate,
    startDateKey: normalizedSchedule.startDateKey,
    endDate: normalizedSchedule.endDate,
    endDateKey: normalizedSchedule.endDateKey,
    callingWindow: normalizedSchedule.callingWindow,
    assignedStaff: normalizedStaff,
    status: 'draft',
    createdBy: actor._id,
    updatedBy: actor._id,
  });

  await recordAuditLog({
    req,
    actor,
    action: 'CAMPAIGN_CREATED',
    resourceType: 'campaign',
    resourceId: created._id,
    status: 'success',
    details: {
      language: created.language,
      startDateKey: created.startDateKey,
      endDateKey: created.endDateKey,
      timezone: created.callingWindow.timezone,
      assignedStaffCount: normalizedStaff.length,
    },
  });

  if (normalizedStaff.length > 0) {
    await recordAuditLog({
      req,
      actor,
      action: 'CAMPAIGN_STAFF_ASSIGNED',
      resourceType: 'campaign',
      resourceId: created._id,
      status: 'success',
      details: {
        addedStaffCount: normalizedStaff.length,
        removedStaffCount: 0,
        totalStaffCount: normalizedStaff.length,
      },
    });
  }

  return getCampaignById({ campaignId: created._id, actor, req });
}

async function updateCampaign({ campaignId, data, actor, req }) {
  assertValidObjectId(campaignId, 'campaign ID');

  const existing = await Campaign.findById(campaignId).lean();
  if (!existing) {
    throw createHttpError(404, 'Campaign not found.');
  }
  if (TERMINAL_CAMPAIGN_STATUSES.includes(existing.status)) {
    throw createHttpError(
      409,
      `Cannot update a campaign that is already ${existing.status}.`
    );
  }

  const mergedWindow = data.callingWindow
    ? {
        ...existing.callingWindow,
        ...data.callingWindow,
      }
    : existing.callingWindow;

  const schedule = validateCampaignSchedule({
    startDate: data.startDate !== undefined ? data.startDate : existing.startDateKey,
    endDate: data.endDate !== undefined ? data.endDate : existing.endDateKey,
    callingWindow: mergedWindow,
  });

  const updateFields = {
    updatedBy: actor._id,
    callingWindow: schedule.callingWindow,
    startDate: schedule.startDate,
    startDateKey: schedule.startDateKey,
    endDate: schedule.endDate,
    endDateKey: schedule.endDateKey,
  };

  if (data.name !== undefined) updateFields.name = data.name;
  if (data.description !== undefined) updateFields.description = data.description;
  if (data.objective !== undefined) updateFields.objective = data.objective;
  if (data.language !== undefined) updateFields.language = data.language;

  let staffDiff = null;
  if (data.assignedStaff !== undefined) {
    const previousSet = new Set((existing.assignedStaff || []).map((id) => String(id)));
    const nextStaff = await validateAndNormalizeAssignedStaff(data.assignedStaff);
    const nextSet = new Set(nextStaff.map((id) => String(id)));
    const addedCount = [...nextSet].filter((id) => !previousSet.has(id)).length;
    const removedCount = [...previousSet].filter((id) => !nextSet.has(id)).length;
    updateFields.assignedStaff = nextStaff;
    if (addedCount > 0 || removedCount > 0) {
      staffDiff = {
        addedStaffCount: addedCount,
        removedStaffCount: removedCount,
        totalStaffCount: nextStaff.length,
      };
    }
  }

  const updated = await Campaign.findOneAndUpdate(
    { _id: campaignId, status: { $nin: TERMINAL_CAMPAIGN_STATUSES } },
    { $set: updateFields },
    { new: true }
  );

  if (!updated) {
    throw createHttpError(409, 'Campaign cannot be modified because its status is terminal.');
  }

  await recordAuditLog({
    req,
    actor,
    action: 'CAMPAIGN_UPDATED',
    resourceType: 'campaign',
    resourceId: updated._id,
    status: 'success',
    details: {
      updatedFields: Object.keys(data),
    },
  });

  if (staffDiff) {
    await recordAuditLog({
      req,
      actor,
      action: 'CAMPAIGN_STAFF_ASSIGNED',
      resourceType: 'campaign',
      resourceId: updated._id,
      status: 'success',
      details: staffDiff,
    });
  }

  return getCampaignById({ campaignId: updated._id, actor, req });
}

async function transitionCampaignLifecycle({
  campaignId,
  allowedFromStatuses,
  targetStatus,
  auditAction,
  confirmEmpty = false,
  reason = '',
  actor,
  req,
  now = null,
  bridgeService = undefined,
  _testHooks = null,
}) {
  assertValidObjectId(campaignId, 'campaign ID');
  const hasExplicitNow = now instanceof Date;
  const txNow = hasExplicitNow ? now : new Date();

  // MongoDB replica-set transaction for campaign pause/cancel/completed cross-call propagation.
  if (targetStatus === 'paused' || targetStatus === 'cancelled' || targetStatus === 'completed') {
    let txResult = null;
    for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
      try {
        txResult = await runInMongoTransaction(
          async (session) => {
            const existing = await Campaign.findById(campaignId).session(session).lean();
            if (!existing) {
              throw createHttpError(404, 'Campaign not found.');
            }

            const check = validateCampaignStatusTransition({
              campaign: existing,
              targetStatus,
              eligibleLeadsCount: null,
              confirmEmpty,
              now: txNow,
            });
            if (!check.valid) {
              throw createHttpError(check.statusCode, check.message, { code: check.code });
            }

            const timestampUpdates = {
              status: targetStatus,
              updatedBy: actor._id,
            };
            if (targetStatus === 'paused') {
              timestampUpdates.pausedAt = txNow;
            } else if (targetStatus === 'completed') {
              timestampUpdates.completedAt = txNow;
            } else if (targetStatus === 'cancelled') {
              timestampUpdates.cancelledAt = txNow;
              if (reason) timestampUpdates.cancellationReason = reason;
            }

            const updated = await Campaign.findOneAndUpdate(
              { _id: campaignId, status: { $in: allowedFromStatuses } },
              { $set: timestampUpdates },
              { new: true, session }
            );

            if (!updated) {
              const current = await Campaign.findById(campaignId)
                .select('status')
                .session(session)
                .lean();
              if (!current) {
                throw createHttpError(404, 'Campaign not found.');
              }
              throw createHttpError(
                409,
                `Concurrent state conflict: campaign is currently "${current.status}" and cannot transition to "${targetStatus}".`
              );
            }

            const propagation = await propagateCampaignStopInTx({
              campaignId: updated._id,
              targetStatus,
              reason,
              actor,
              req,
              now: txNow,
              session,
            });

            if (_testHooks && typeof _testHooks.beforeCampaignCommitInTx === 'function') {
              await _testHooks.beforeCampaignCommitInTx({ session, updated, propagation });
            }

            await recordAuditLog({
              req,
              actor,
              action: auditAction,
              resourceType: 'campaign',
              resourceId: updated._id,
              status: 'success',
              session,
              details: {
                fromStatus: existing.status,
                toStatus: targetStatus,
                ...(reason ? { hasReason: true } : {}),
                cancelledQueueCount: propagation.cancelledQueueCount,
                releasedLeaseQueueCount: propagation.releasedLeaseQueueCount,
                parkedPendingTerminationQueueCount: propagation.parkedPendingTerminationQueueCount,
                closedSessionCount: propagation.closedSessionIds.length,
                pendingTerminationCount: propagation.terminationTargets.length,
              },
            });

            return { updated, propagation };
          },
          { requireTransaction: true }
        );
        break;
      } catch (err) {
        if (isWriteConflictError(err) && txAttempt < 6) {
          await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
          continue;
        }
        throw err;
      }
    }

    const { updated, propagation } = txResult;

    if (_testHooks && typeof _testHooks.afterCampaignTxBeforeTerminationFlush === 'function') {
      await _testHooks.afterCampaignTxBeforeTerminationFlush({ updated, propagation });
    }

    let terminationResults = [];
    if (propagation.terminationTargets.length > 0) {
      terminationResults = await flushPendingProviderTerminations({
        terminationTargets: propagation.terminationTargets,
        ...(bridgeService ? { bridgeService } : {}),
        ...(hasExplicitNow ? { now: txNow } : {}),
        req,
        actor,
      });
    }

    const detail = await getCampaignById({ campaignId: updated._id, actor, req });
    return {
      ...detail,
      propagation: {
        action: targetStatus,
        cancelledQueueCount: propagation.cancelledQueueCount,
        releasedLeaseQueueCount: propagation.releasedLeaseQueueCount,
        parkedPendingTerminationQueueCount: propagation.parkedPendingTerminationQueueCount,
        pausedRetryScheduledQueueCount: propagation.pausedRetryScheduledQueueCount,
        preservedPausedQueueCount: propagation.preservedPausedQueueCount,
        closedSessionCount: propagation.closedSessionIds.length,
        providerTerminationsAttempted: terminationResults.length,
        providerTerminationsCompleted: terminationResults.filter((r) => r.status === 'completed')
          .length,
        providerTerminationsFailed: terminationResults.filter((r) => r.status === 'failed').length,
      },
    };
  }

  const existing = await Campaign.findById(campaignId).lean();
  if (!existing) {
    throw createHttpError(404, 'Campaign not found.');
  }

  let eligibleLeadsCount = null;
  if (targetStatus === 'active' && existing.status === 'draft') {
    const analytics = await getSingleCampaignAnalytics(existing);
    eligibleLeadsCount = analytics.eligibleLeads;
  }

  const check = validateCampaignStatusTransition({
    campaign: existing,
    targetStatus,
    eligibleLeadsCount,
    confirmEmpty,
    now: txNow,
  });

  if (!check.valid) {
    throw createHttpError(check.statusCode, check.message, { code: check.code });
  }

  const timestampUpdates = {
    status: targetStatus,
    updatedBy: actor._id,
  };
  if (targetStatus === 'active' && existing.status === 'draft') {
    timestampUpdates.activatedAt = txNow;
  } else if (targetStatus === 'active' && existing.status === 'paused') {
    timestampUpdates.resumedAt = txNow;
  } else if (targetStatus === 'completed') {
    timestampUpdates.completedAt = txNow;
  }

  // Atomic conditional update prevents concurrent lifecycle transition races
  const updated = await Campaign.findOneAndUpdate(
    { _id: campaignId, status: { $in: allowedFromStatuses } },
    { $set: timestampUpdates },
    { new: true }
  );

  if (!updated) {
    const current = await Campaign.findById(campaignId).select('status').lean();
    if (!current) {
      throw createHttpError(404, 'Campaign not found.');
    }
    throw createHttpError(
      409,
      `Concurrent state conflict: campaign is currently "${current.status}" and cannot transition to "${targetStatus}".`
    );
  }

  let unresolvedTerminationCount = 0;
  if (targetStatus === 'active' && existing.status === 'paused') {
    unresolvedTerminationCount = await CallSession.countDocuments({
      campaignId: updated._id,
      $or: [
        { pendingProviderTermination: true },
        { providerTerminationStatus: { $in: ['pending', 'failed'] } },
      ],
    });
  }

  await recordAuditLog({
    req,
    actor,
    action: auditAction,
    resourceType: 'campaign',
    resourceId: updated._id,
    status: 'success',
    details: {
      fromStatus: existing.status,
      toStatus: targetStatus,
      ...(typeof eligibleLeadsCount === 'number' ? { eligibleLeadsCount } : {}),
      ...(targetStatus === 'active' && existing.status === 'draft'
        ? { confirmEmpty: Boolean(confirmEmpty) }
        : {}),
      ...(targetStatus === 'active' && existing.status === 'paused'
        ? { unresolvedTerminationCount }
        : {}),
      ...(reason ? { hasReason: true } : {}),
    },
  });

  const detail = await getCampaignById({ campaignId: updated._id, actor, req });
  if (targetStatus === 'active' && existing.status === 'paused') {
    return {
      ...detail,
      unresolvedTerminationCount,
    };
  }
  return detail;
}

function buildSafeLeadFilterFromInput(filters = {}) {
  const query = {};
  if (filters.status) query.status = filters.status;
  if (filters.language) query.preferredLanguage = filters.language;
  if (filters.source) query.source = filters.source;
  if (filters.consentStatus) query.consentStatus = filters.consentStatus;
  if (filters.doNotCall === 'true') query.doNotCall = true;
  if (filters.doNotCall === 'false') query.doNotCall = false;

  if (filters.course) {
    const escapedCourse = escapeRegex(filters.course);
    query.course = { $regex: escapedCourse, $options: 'i' };
  }

  if (filters.search) {
    const escapedSearch = escapeRegex(filters.search);
    query.$or = [
      { studentName: { $regex: escapedSearch, $options: 'i' } },
      { normalizedMobile: { $regex: escapedSearch, $options: 'i' } },
      { rawMobile: { $regex: escapedSearch, $options: 'i' } },
      { course: { $regex: escapedSearch, $options: 'i' } },
    ];
  }

  return query;
}

async function listCampaignLeads({ campaignId, query, actor, req }) {
  assertValidObjectId(campaignId, 'campaign ID');

  const campaign = await Campaign.findById(campaignId).lean();
  if (!campaign) {
    throw createHttpError(404, 'Campaign not found.');
  }

  await assertCampaignReadAccess({ campaign, actor, req });

  const {
    page = 1,
    limit = 20,
    search,
    eligibility = 'all',
    leadStatus,
    consentStatus,
  } = query;

  const pipeline = [
    { $match: { campaignId: new mongoose.Types.ObjectId(campaignId) } },
    {
      $lookup: {
        from: Lead.collection.name,
        localField: 'leadId',
        foreignField: '_id',
        as: 'lead',
      },
    },
    { $unwind: { path: '$lead', preserveNullAndEmptyArrays: true } },
  ];

  const leadMatch = {};
  if (leadStatus) leadMatch['lead.status'] = leadStatus;
  if (consentStatus) leadMatch['lead.consentStatus'] = consentStatus;

  if (search) {
    const escaped = escapeRegex(search);
    const searchOr = [
      { 'lead.studentName': { $regex: escaped, $options: 'i' } },
      { 'lead.course': { $regex: escaped, $options: 'i' } },
      { 'lead.qualification': { $regex: escaped, $options: 'i' } },
    ];
    // Prevent Staff from probing hidden full mobile numbers via search
    if (actor.role === ROLES.ADMIN) {
      searchOr.push({ 'lead.normalizedMobile': { $regex: escaped, $options: 'i' } });
    }
    leadMatch.$or = searchOr;
  }

  if (eligibility === 'eligible') {
    leadMatch['lead._id'] = { $exists: true };
    leadMatch['lead.doNotCall'] = { $ne: true };
    leadMatch['lead.status'] = { $nin: ['opted_out', 'invalid', 'converted'] };
    if (leadStatus && ['opted_out', 'invalid', 'converted'].includes(leadStatus)) {
      leadMatch['lead._id'] = null; // contradictory filter safely yields empty set
    }
    leadMatch['lead.consentStatus'] = { $ne: 'opted_out' };
    if (consentStatus === 'opted_out') {
      leadMatch['lead._id'] = null;
    }
  } else if (eligibility === 'excluded') {
    leadMatch.$and = [
      {
        $or: [
          { lead: null },
          { 'lead.doNotCall': true },
          { 'lead.status': { $in: ['opted_out', 'invalid', 'converted'] } },
          { 'lead.consentStatus': 'opted_out' },
        ],
      },
    ];
  }

  if (Object.keys(leadMatch).length > 0) {
    pipeline.push({ $match: leadMatch });
  }

  pipeline.push(
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $facet: {
        items: [{ $skip: (page - 1) * limit }, { $limit: limit }],
        totalCount: [{ $count: 'count' }],
      },
    }
  );

  const [aggResult] = await CampaignLead.aggregate(pipeline);
  const rawItems = aggResult?.items || [];
  const total = aggResult?.totalCount?.[0]?.count || 0;

  const items = rawItems.map((row) =>
    projectCampaignLeadForRole({
      membership: row,
      lead: row.lead || null,
      viewerRole: actor.role,
    })
  );

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

/**
 * Streams candidate Lead records in bounded 500-item batches using cursor/keyset pagination
 * so large selections never buffer up to 10,000+ Mongoose documents in RAM at once.
 */
async function* iterateLeadBatches({ mode, leadIds = [], filters = {} }) {
  const leadProjection =
    '_id studentName normalizedMobile rawMobile course qualification preferredLanguage status doNotCall consentStatus consentSource consentEvidenceRef';

  if (mode === 'individual') {
    const uniqueIds = [...new Set(leadIds.map((id) => String(id).trim()))].map(
      (id) => new mongoose.Types.ObjectId(id)
    );
    for (let i = 0; i < uniqueIds.length; i += CAMPAIGN_SELECTION_BATCH_SIZE) {
      const sliceIds = uniqueIds.slice(i, i + CAMPAIGN_SELECTION_BATCH_SIZE);
      const batch = await Lead.find({ _id: { $in: sliceIds } })
        .select(leadProjection)
        .sort({ _id: 1 })
        .lean();
      if (batch.length > 0) {
        yield batch;
      }
    }
    return;
  }

  const baseFilter = buildSafeLeadFilterFromInput(filters);
  let lastId = null;

  while (true) {
    const pagedFilter = lastId
      ? { $and: [baseFilter, { _id: { $gt: lastId } }] }
      : baseFilter;

    const batch = await Lead.find(pagedFilter)
      .select(leadProjection)
      .sort({ _id: 1 })
      .limit(CAMPAIGN_SELECTION_BATCH_SIZE)
      .lean();

    if (batch.length === 0) break;
    yield batch;
    lastId = batch[batch.length - 1]._id;
    if (batch.length < CAMPAIGN_SELECTION_BATCH_SIZE) break;
  }
}

async function previewCampaignLeadSelection({ campaignId, data, actor }) {
  assertValidObjectId(campaignId, 'campaign ID');

  const campaign = await Campaign.findById(campaignId).lean();
  if (!campaign) {
    throw createHttpError(404, 'Campaign not found.');
  }
  if (TERMINAL_CAMPAIGN_STATUSES.includes(campaign.status)) {
    throw createHttpError(
      409,
      `Cannot preview lead selection for a ${campaign.status} campaign.`
    );
  }

  let matchedCount = 0;
  let missingLeadIdsCount = 0;

  if (data.mode === 'individual') {
    const uniqueIds = [...new Set((data.leadIds || []).map((id) => String(id).trim()))];
    matchedCount = await Lead.countDocuments({ _id: { $in: uniqueIds } });
    missingLeadIdsCount = Math.max(0, uniqueIds.length - matchedCount);
  } else {
    const leadFilter = buildSafeLeadFilterFromInput(data.filters || {});
    matchedCount = await Lead.countDocuments(leadFilter);
    if (matchedCount > CAMPAIGN_MAX_BULK_SELECTION_LEADS) {
      throw createHttpError(
        400,
        `Filter matches ${matchedCount} leads, exceeding the maximum bulk selection limit of ${CAMPAIGN_MAX_BULK_SELECTION_LEADS}. Please refine your filters.`
      );
    }
  }

  let alreadyInCampaignCount = 0;
  let newlySelectableCount = 0;
  let eligibleCount = 0;
  let excludedCount = 0;
  let authorizedForFutureCallingCount = 0;
  const exclusionBreakdown = { doNotCall: 0, optedOut: 0, invalid: 0, converted: 0 };
  const consentBreakdown = {
    grantedWithEvidence: 0,
    grantedMissingEvidence: 0,
    unknown: 0,
    optedOut: 0,
  };
  const sampleRows = [];
  const SAMPLE_LIMIT = 25;

  for await (const batch of iterateLeadBatches({
    mode: data.mode,
    leadIds: data.leadIds,
    filters: data.filters,
  })) {
    const batchIds = batch.map((l) => l._id);
    const existingRows = await CampaignLead.find({
      campaignId: campaign._id,
      leadId: { $in: batchIds },
    })
      .select('leadId')
      .lean();
    const existingSet = new Set(existingRows.map((r) => String(r.leadId)));

    for (const lead of batch) {
      const alreadySelected = existingSet.has(String(lead._id));
      if (alreadySelected) {
        alreadyInCampaignCount += 1;
      } else {
        newlySelectableCount += 1;
      }

      const evaluation = evaluateLeadCampaignEligibility(lead);
      if (evaluation.isCampaignEligible) {
        eligibleCount += 1;
      } else {
        excludedCount += 1;
        if (evaluation.exclusionReasons.includes('do_not_call')) exclusionBreakdown.doNotCall += 1;
        if (evaluation.exclusionReasons.includes('opted_out')) exclusionBreakdown.optedOut += 1;
        if (evaluation.exclusionReasons.includes('invalid')) exclusionBreakdown.invalid += 1;
        if (evaluation.exclusionReasons.includes('converted')) exclusionBreakdown.converted += 1;
      }

      if (evaluation.isAuthorizedForFutureCalling) {
        authorizedForFutureCallingCount += 1;
      }

      if (evaluation.consentStatus === 'opted_out' || lead.doNotCall || lead.status === 'opted_out') {
        consentBreakdown.optedOut += 1;
      } else if (evaluation.consentStatus === 'granted') {
        if (evaluation.hasVerifiedCallingConsent) {
          consentBreakdown.grantedWithEvidence += 1;
        } else {
          consentBreakdown.grantedMissingEvidence += 1;
        }
      } else {
        consentBreakdown.unknown += 1;
      }

      if (sampleRows.length < SAMPLE_LIMIT) {
        sampleRows.push({
          ...projectCampaignLeadForRole({
            membership: { selectionMode: data.mode },
            lead,
            viewerRole: actor.role,
          }),
          alreadyInCampaign: alreadySelected,
        });
      }
    }
  }

  return {
    campaignId: String(campaign._id),
    mode: data.mode,
    limits: {
      batchSize: CAMPAIGN_SELECTION_BATCH_SIZE,
      maxBulkLeads: CAMPAIGN_MAX_BULK_SELECTION_LEADS,
    },
    matchedCount,
    missingLeadIdsCount,
    alreadyInCampaignCount,
    newlySelectableCount,
    eligibleCount,
    excludedCount,
    authorizedForFutureCallingCount,
    exclusionBreakdown,
    consentBreakdown,
    callingConsentNotice:
      'Campaign eligibility does not authorize outbound calling. Only leads with verified consent evidence (consentStatus="granted" + consentSource + consentEvidenceRef) may be evaluated for future calling.',
    sampleRows,
  };
}

function isDuplicateKeyWriteError(writeErr) {
  return Boolean(
    writeErr && (writeErr.code === 11000 || (writeErr.err && writeErr.err.code === 11000))
  );
}

function classifyBulkInsertFailure(err, batchLength) {
  if (err && Array.isArray(err.writeErrors) && err.writeErrors.length > 0) {
    const dupErrors = err.writeErrors.filter(isDuplicateKeyWriteError);
    const nonDupErrors = err.writeErrors.filter((w) => !isDuplicateKeyWriteError(w));
    const insertedDocs = Array.isArray(err.insertedDocs) ? err.insertedDocs : [];
    const insertedCount = Array.isArray(err.insertedDocs)
      ? insertedDocs.length
      : typeof err.result?.insertedCount === 'number'
        ? err.result.insertedCount
        : Math.max(0, batchLength - err.writeErrors.length);
    const eligibleInsertedCount = insertedDocs.filter(
      (doc) => doc.eligibilityAtSelection === 'eligible'
    ).length;
    const excludedInsertedCount = insertedDocs.filter(
      (doc) => doc.eligibilityAtSelection === 'excluded'
    ).length;
    return {
      onlyDuplicates: nonDupErrors.length === 0 && dupErrors.length > 0,
      insertedCount,
      eligibleInsertedCount,
      excludedInsertedCount,
      duplicateCount: dupErrors.length,
      failedCount: Math.max(0, batchLength - insertedCount - dupErrors.length),
    };
  }

  if (err && err.code === 11000) {
    const insertedDocs = Array.isArray(err.insertedDocs) ? err.insertedDocs : [];
    const insertedCount = Array.isArray(err.insertedDocs)
      ? insertedDocs.length
      : typeof err.result?.insertedCount === 'number'
        ? err.result.insertedCount
        : 0;
    const eligibleInsertedCount = insertedDocs.filter(
      (doc) => doc.eligibilityAtSelection === 'eligible'
    ).length;
    const excludedInsertedCount = insertedDocs.filter(
      (doc) => doc.eligibilityAtSelection === 'excluded'
    ).length;
    const duplicateCount = Math.max(1, batchLength - insertedCount);
    return {
      onlyDuplicates: true,
      insertedCount,
      eligibleInsertedCount,
      excludedInsertedCount,
      duplicateCount,
      failedCount: 0,
    };
  }

  return {
    onlyDuplicates: false,
    insertedCount: 0,
    eligibleInsertedCount: 0,
    excludedInsertedCount: 0,
    duplicateCount: 0,
    failedCount: batchLength,
  };
}

async function addLeadsToCampaign({ campaignId, data, actor, req }) {
  assertValidObjectId(campaignId, 'campaign ID');

  const campaign = await Campaign.findById(campaignId).lean();
  if (!campaign) {
    throw createHttpError(404, 'Campaign not found.');
  }
  if (TERMINAL_CAMPAIGN_STATUSES.includes(campaign.status)) {
    throw createHttpError(
      409,
      `Cannot add leads to a ${campaign.status} campaign.`
    );
  }

  let matchedCount = 0;
  let missingLeadIdsCount = 0;
  if (data.mode === 'individual') {
    const uniqueIds = [...new Set((data.leadIds || []).map((id) => String(id).trim()))];
    matchedCount = await Lead.countDocuments({ _id: { $in: uniqueIds } });
    missingLeadIdsCount = Math.max(0, uniqueIds.length - matchedCount);
  } else {
    const leadFilter = buildSafeLeadFilterFromInput(data.filters || {});
    matchedCount = await Lead.countDocuments(leadFilter);
    if (matchedCount > CAMPAIGN_MAX_BULK_SELECTION_LEADS) {
      throw createHttpError(
        400,
        `Filter matches ${matchedCount} leads, exceeding the maximum bulk selection limit of ${CAMPAIGN_MAX_BULK_SELECTION_LEADS}. Please refine your filters.`
      );
    }
  }

  const summary = {
    matchedCount,
    missingLeadIdsCount,
    processedCount: 0,
    addedCount: 0,
    eligibleAddedCount: 0,
    excludedAddedCount: 0,
    alreadyInCampaignCount: 0,
    excludedSkippedCount: 0,
    failedCount: 0,
    batchesProcessed: 0,
  };

  for await (const batch of iterateLeadBatches({
    mode: data.mode,
    leadIds: data.leadIds,
    filters: data.filters,
  })) {
    const batchIds = batch.map((l) => l._id);
    const existingRows = await CampaignLead.find({
      campaignId: campaign._id,
      leadId: { $in: batchIds },
    })
      .select('leadId')
      .lean();
    const existingSet = new Set(existingRows.map((r) => String(r.leadId)));

    const docsToInsert = [];
    for (const lead of batch) {
      summary.processedCount += 1;

      if (existingSet.has(String(lead._id))) {
        summary.alreadyInCampaignCount += 1;
        continue;
      }

      const evaluation = evaluateLeadCampaignEligibility(lead);
      if (!evaluation.isCampaignEligible && data.includeExcluded !== true) {
        summary.excludedSkippedCount += 1;
        continue;
      }

      docsToInsert.push({
        campaignId: campaign._id,
        leadId: lead._id,
        selectionMode: data.mode,
        eligibilityAtSelection: evaluation.isCampaignEligible ? 'eligible' : 'excluded',
        exclusionReasonAtSelection: evaluation.primaryExclusionReason || '',
        addedBy: actor._id,
      });
    }

    if (docsToInsert.length > 0) {
      try {
        const inserted = await CampaignLead.insertMany(docsToInsert, { ordered: false });
        summary.addedCount += inserted.length;
        for (const doc of inserted) {
          if (doc.eligibilityAtSelection === 'eligible') {
            summary.eligibleAddedCount += 1;
          } else {
            summary.excludedAddedCount += 1;
          }
        }
      } catch (err) {
        const classified = classifyBulkInsertFailure(err, docsToInsert.length);
        summary.addedCount += classified.insertedCount;
        summary.eligibleAddedCount += classified.eligibleInsertedCount;
        summary.excludedAddedCount += classified.excludedInsertedCount;
        summary.alreadyInCampaignCount += classified.duplicateCount;

        if (!classified.onlyDuplicates) {
          summary.failedCount += classified.failedCount;
          await recordAuditLog({
            req,
            actor,
            action: 'CAMPAIGN_LEADS_ADD_PARTIAL_FAILURE',
            resourceType: 'campaign',
            resourceId: campaign._id,
            status: 'failure',
            details: {
              selectionMode: data.mode,
              ...summary,
            },
          });

          throw createHttpError(
            500,
            'Partial failure occurred while adding leads to campaign. Completed batches were preserved safely and the request can be retried without creating duplicates.',
            {
              code: 'PARTIAL_BATCH_FAILURE',
              extra: {
                partialFailure: true,
                summary,
              },
            }
          );
        }
      }
    }

    summary.batchesProcessed += 1;
  }

  await recordAuditLog({
    req,
    actor,
    action: 'CAMPAIGN_LEADS_ADDED',
    resourceType: 'campaign',
    resourceId: campaign._id,
    status: 'success',
    details: {
      selectionMode: data.mode,
      matchedCount: summary.matchedCount,
      addedCount: summary.addedCount,
      eligibleAddedCount: summary.eligibleAddedCount,
      excludedAddedCount: summary.excludedAddedCount,
      alreadyInCampaignCount: summary.alreadyInCampaignCount,
      excludedSkippedCount: summary.excludedSkippedCount,
    },
  });

  const analytics = await getSingleCampaignAnalytics(campaign);
  return {
    summary,
    analytics,
  };
}

async function removeLeadFromCampaign({ campaignId, leadId, actor, req }) {
  assertValidObjectId(campaignId, 'campaign ID');
  assertValidObjectId(leadId, 'lead ID');

  const campaign = await Campaign.findById(campaignId).lean();
  if (!campaign) {
    throw createHttpError(404, 'Campaign not found.');
  }
  if (TERMINAL_CAMPAIGN_STATUSES.includes(campaign.status)) {
    throw createHttpError(
      409,
      `Cannot remove leads from a ${campaign.status} campaign.`
    );
  }

  const deleted = await CampaignLead.findOneAndDelete({
    campaignId: campaign._id,
    leadId,
  }).lean();

  if (!deleted) {
    throw createHttpError(404, 'Lead is not a member of this campaign.');
  }

  await recordAuditLog({
    req,
    actor,
    action: 'CAMPAIGN_LEAD_REMOVED',
    resourceType: 'campaign',
    resourceId: campaign._id,
    status: 'success',
    details: {
      removedLeadId: String(leadId),
    },
  });

  const analytics = await getSingleCampaignAnalytics(campaign);
  return {
    removedLeadId: String(leadId),
    analytics,
  };
}

module.exports = {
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
  summarizeCampaignsMembership,
};
