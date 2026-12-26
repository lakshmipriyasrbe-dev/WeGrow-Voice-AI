const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const CallSession = require('../models/CallSession');
const AiAgent = require('../models/AiAgent');
const KnowledgeSeries = require('../models/KnowledgeSeries');
const KnowledgeBase = require('../models/KnowledgeBase');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { ROLES } = require('../config/permissions');
const { summarizeCampaignsMembership } = require('./campaignService');
const { resolveAuditLogsAuthority } = require('./auditService');
const {
  resolveDateBounds,
  computeCallAnalytics,
  getCampaignCallMetricsMap,
} = require('./callAnalyticsService');
const { LIVE_CALLING_ENABLED } = require('../utils/callingCompliance');
const { maskMobileNumber } = require('../utils/campaignEligibility');

function getRangeStartDate(range) {
  return resolveDateBounds({ range }).startDate;
}

async function getTeamSummary() {
  const [totalUsers, activeUsers, activeAdmins, activeStaff, inactiveUsers] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ isActive: true }),
    User.countDocuments({ role: ROLES.ADMIN, isActive: true }),
    User.countDocuments({ role: ROLES.STAFF, isActive: true }),
    User.countDocuments({ isActive: false }),
  ]);

  return {
    totalUsers,
    activeUsers,
    activeAdmins,
    activeStaff,
    inactiveUsers,
  };
}

function sanitizeRecentAuditEvent(event) {
  return {
    _id: event._id,
    action: event.action,
    status: event.status,
    actorEmail: event.actorEmail,
    actorRole: event.actorRole,
    resourceType: event.resourceType,
    createdAt: event.createdAt,
  };
}

async function resolveAndSanitizeRecentAuditEvents(rawEvents) {
  const resolved = await resolveAuditLogsAuthority(rawEvents, {
    AiAgentModel: AiAgent,
    KnowledgeSeriesModel: KnowledgeSeries,
    KnowledgeBaseModel: KnowledgeBase,
    OperationCommitLedgerModel: OperationCommitLedger,
  });

  return resolved
    .filter((entry) => entry.isAuthoritativeVisible)
    .slice(0, 10)
    .map(sanitizeRecentAuditEvent);
}

async function getSecuritySummary(startDate) {
  const dateFilter = startDate ? { createdAt: { $gte: startDate } } : {};
  const visibleAuditFilter = {
    ...dateFilter,
    $or: [{ isFenced: { $ne: true } }, { auditState: { $ne: 'superseded' } }],
  };

  const [loginSuccessCount, loginFailedCount, accessDeniedCount, totalEventsInRange, rawRecentEvents] =
    await Promise.all([
      AuditLog.countDocuments({ ...dateFilter, action: 'LOGIN_SUCCESS', status: 'success' }),
      AuditLog.countDocuments({ ...dateFilter, action: 'LOGIN_FAILED', status: 'failure' }),
      AuditLog.countDocuments({ ...dateFilter, action: 'ACCESS_DENIED', status: 'failure' }),
      AuditLog.countDocuments(visibleAuditFilter),
      AuditLog.find(visibleAuditFilter)
        .select(
          'action status actorEmail actorRole resourceType isFenced canonicalOwnerType canonicalOwnerId operationId fenceToken payloadHash auditState createdAt'
        )
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
    ]);

  const recentEvents = await resolveAndSanitizeRecentAuditEvents(rawRecentEvents);

  return {
    authSummary: {
      loginSuccessCount,
      loginFailedCount,
      accessDeniedCount,
      totalEventsInRange,
    },
    recentEvents,
  };
}

async function getLiveLeadMetrics(startDate) {
  const dateFilter = startDate ? { createdAt: { $gte: startDate } } : {};

  const [
    totalLeadsCount,
    convertedCount,
    interestedCount,
    optedOutCount,
    byStatusAgg,
    bySourceAgg,
    byCourseAgg,
    recentLeads,
  ] = await Promise.all([
    Lead.countDocuments(dateFilter),
    Lead.countDocuments({ ...dateFilter, status: 'converted' }),
    Lead.countDocuments({ ...dateFilter, status: 'interested' }),
    Lead.countDocuments({ ...dateFilter, status: 'opted_out' }),
    Lead.aggregate([
      { $match: dateFilter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
    Lead.aggregate([
      { $match: dateFilter },
      { $group: { _id: '$source', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
    Lead.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: {
            $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$course', ''] } }, 0] }, '$course', 'Unspecified'],
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
    Lead.find(dateFilter)
      .select('studentName course status source preferredLanguage createdAt updatedAt')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean(),
  ]);

  const conversionRatePct =
    totalLeadsCount > 0 ? Number(((convertedCount / totalLeadsCount) * 100).toFixed(1)) : 0;

  return {
    totalLeads: { available: true, value: totalLeadsCount, requiredModule: 'Lead Management' },
    convertedAdmissions: { available: true, value: convertedCount, requiredModule: 'Lead Management' },
    recentLeads,
    analytics: {
      available: true,
      requiredModule: 'Lead Management',
      byStatus: byStatusAgg.map((row) => ({ status: row._id, count: row.count })),
      bySource: bySourceAgg.map((row) => ({ source: row._id, count: row.count })),
      byCourse: byCourseAgg.map((row) => ({ course: row._id, count: row.count })),
      conversionSummary: {
        totalLeads: totalLeadsCount,
        convertedCount,
        interestedCount,
        optedOutCount,
        conversionRatePct,
      },
    },
  };
}

async function getLiveCallMetrics(startDate, range = '7d') {
  const analytics = await computeCallAnalytics({
    range: startDate ? range : 'all',
    dateFrom: startDate,
    includeBreakdowns: false,
  });

  const recentCallDocs = await CallSession.find(analytics.sessionMatch)
    .select(
      '_id campaignId leadId agentId maskedMobile status telephonyState outcome executionMode isSimulated durationSeconds followUpStatus requiresHumanHandover optOutDetected createdAt'
    )
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();

  let recentCalls = [];
  if (recentCallDocs.length > 0) {
    const campaignIds = [...new Set(recentCallDocs.map((c) => String(c.campaignId)).filter(Boolean))];
    const leadIds = [...new Set(recentCallDocs.map((c) => String(c.leadId)).filter(Boolean))];
    const agentIds = [...new Set(recentCallDocs.map((c) => String(c.agentId)).filter(Boolean))];

    const [campaigns, leads, agents] = await Promise.all([
      campaignIds.length > 0
        ? Campaign.find({ _id: { $in: campaignIds } }).select('_id name').lean()
        : Promise.resolve([]),
      leadIds.length > 0
        ? Lead.find({ _id: { $in: leadIds } }).select('_id studentName normalizedMobile').lean()
        : Promise.resolve([]),
      agentIds.length > 0
        ? AiAgent.find({ _id: { $in: agentIds } }).select('_id name').lean()
        : Promise.resolve([]),
    ]);

    const campaignMap = new Map(campaigns.map((d) => [String(d._id), d]));
    const leadMap = new Map(leads.map((d) => [String(d._id), d]));
    const agentMap = new Map(agents.map((d) => [String(d._id), d]));

    recentCalls = recentCallDocs.map((doc) => {
      const leadDoc = leadMap.get(String(doc.leadId));
      const maskedMobile =
        doc.maskedMobile && doc.maskedMobile !== '—'
          ? doc.maskedMobile
          : maskMobileNumber(leadDoc?.normalizedMobile || '');

      return {
        _id: doc._id,
        campaignId: doc.campaignId,
        campaignName: campaignMap.get(String(doc.campaignId))?.name || '—',
        leadId: doc.leadId,
        studentName: leadDoc?.studentName || '—',
        maskedMobile,
        agentId: doc.agentId,
        agentName: agentMap.get(String(doc.agentId))?.name || '—',
        status: doc.status,
        telephonyState: doc.telephonyState || 'not_applicable',
        outcome: doc.outcome || 'pending',
        executionMode: doc.executionMode,
        isSimulated: doc.isSimulated !== false,
        durationSeconds: doc.durationSeconds ?? null,
        followUpStatus: doc.followUpStatus || 'pending',
        requiresHumanHandover: Boolean(doc.requiresHumanHandover),
        optOutDetected: Boolean(doc.optOutDetected),
        createdAt: doc.createdAt,
      };
    });
  }

  return {
    totalCalls: {
      available: true,
      value: analytics.summary.totalCalls,
      requiredModule: 'Calling & Telephony',
    },
    connectedCalls: {
      available: true,
      value: analytics.summary.connectedCalls,
      requiredModule: 'Calling & Telephony',
    },
    interestedStudents: {
      available: true,
      value: analytics.summary.interestedStudents,
      requiredModule: 'AI Conversation & Calls',
    },
    pendingFollowUps: {
      available: true,
      value: analytics.summary.pendingFollowUps,
      requiredModule: 'Call History & Follow-ups',
    },
    recentCalls,
    analytics: {
      available: true,
      isSimulatedOnly: !LIVE_CALLING_ENABLED,
      requiredModule: 'Calling & Telephony',
      callsByDay: analytics.callsByDay,
      connectionBreakdown: analytics.connectionBreakdown,
      outcomes: analytics.outcomeBreakdown.buckets,
      avgDurationSec: analytics.summary.avgDurationSec,
      durationSampleCount: analytics.summary.durationSampleCount,
    },
  };
}

async function getLiveCampaignOverview(startDate) {
  const dateFilter = startDate ? { createdAt: { $gte: startDate } } : {};

  const [byStatusAgg, recentCampaigns, recentCampaignEvents] = await Promise.all([
    Campaign.aggregate([
      { $match: dateFilter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    Campaign.find(dateFilter)
      .select('_id name status language startDateKey endDateKey assignedStaff createdAt updatedAt')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean(),
    AuditLog.find({ ...dateFilter, resourceType: 'campaign' })
      .select('action status actorEmail actorRole resourceType createdAt')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean(),
  ]);

  const statusCounts = {
    draft: 0,
    active: 0,
    paused: 0,
    completed: 0,
    cancelled: 0,
  };
  let totalCampaigns = 0;
  for (const row of byStatusAgg) {
    const count = row.count || 0;
    totalCampaigns += count;
    if (Object.prototype.hasOwnProperty.call(statusCounts, row._id)) {
      statusCounts[row._id] = count;
    }
  }

  const recentCampaignIds = recentCampaigns.map((c) => c._id);
  const [membershipMap, callMetricsMap] = await Promise.all([
    summarizeCampaignsMembership(recentCampaignIds),
    getCampaignCallMetricsMap(recentCampaignIds),
  ]);

  const items = recentCampaigns.map((campaign) => {
    const counts = membershipMap.get(String(campaign._id)) || {
      totalSelectedLeads: 0,
      eligibleLeads: 0,
      excludedLeads: 0,
    };
    const callStats = callMetricsMap.get(String(campaign._id)) || {
      completedCalls: 0,
      remainingCalls: 0,
    };
    return {
      _id: campaign._id,
      name: campaign.name,
      status: campaign.status,
      language: campaign.language,
      startDateKey: campaign.startDateKey,
      endDateKey: campaign.endDateKey,
      assignedStaffCount: Array.isArray(campaign.assignedStaff)
        ? campaign.assignedStaff.length
        : 0,
      totalLeads: counts.totalSelectedLeads,
      eligibleLeads: counts.eligibleLeads,
      excludedLeads: counts.excludedLeads,
      completedCalls: callStats.completedCalls,
      remainingCalls: callStats.remainingCalls,
      callStatsAvailable: true,
      isSimulatedOnly: !LIVE_CALLING_ENABLED,
    };
  });

  return {
    overview: {
      available: true,
      requiredModule: 'Campaign Management',
      summary: {
        totalCampaigns,
        ...statusCounts,
      },
      items,
    },
    recentEvents: recentCampaignEvents,
  };
}

async function getLiveAiAgentOverview(startDate) {
  const dateFilter = startDate ? { createdAt: { $gte: startDate } } : {};

  const [
    totalAgents,
    activeOperationalAgents,
    inactiveAgents,
    draftAgents,
    archivedAgents,
    unsyncedAgents,
    totalKnowledgeSeries,
    kbApproved,
    kbDraft,
    kbArchived,
    rawAgentEvents,
  ] = await Promise.all([
    AiAgent.countDocuments(dateFilter),
    AiAgent.countDocuments({
      ...dateFilter,
      status: 'active',
      syncStatus: 'synced',
      isOperational: true,
    }),
    AiAgent.countDocuments({ ...dateFilter, status: 'inactive', syncStatus: 'synced' }),
    AiAgent.countDocuments({ ...dateFilter, status: 'draft', syncStatus: 'synced' }),
    AiAgent.countDocuments({ ...dateFilter, status: 'archived', syncStatus: 'synced' }),
    AiAgent.countDocuments({
      ...dateFilter,
      $or: [{ syncStatus: { $ne: 'synced' } }, { pendingLedgerOutbox: { $ne: null } }],
    }),
    KnowledgeSeries.countDocuments(dateFilter),
    KnowledgeBase.countDocuments({ ...dateFilter, status: 'approved' }),
    KnowledgeBase.countDocuments({ ...dateFilter, status: 'draft' }),
    KnowledgeBase.countDocuments({ ...dateFilter, status: 'archived' }),
    AuditLog.find({
      ...dateFilter,
      resourceType: { $in: ['ai_agent', 'knowledge_series', 'knowledge_base'] },
      $or: [{ isFenced: { $ne: true } }, { auditState: { $ne: 'superseded' } }],
    })
      .select(
        'action status actorEmail actorRole resourceType isFenced canonicalOwnerType canonicalOwnerId operationId fenceToken payloadHash auditState createdAt'
      )
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
  ]);

  const recentEvents = await resolveAndSanitizeRecentAuditEvents(rawAgentEvents);

  return {
    overview: {
      available: true,
      requiredModule: 'AI Agent Management',
      summary: {
        totalAgents,
        active: activeOperationalAgents,
        inactive: inactiveAgents,
        draft: draftAgents,
        archived: archivedAgents,
        unsyncedPending: unsyncedAgents,
      },
      knowledgeSummary: {
        available: true,
        totalSeries: totalKnowledgeSeries,
        totalVersions: kbApproved + kbDraft + kbArchived,
        approved: kbApproved,
        draft: kbDraft,
        archived: kbArchived,
      },
    },
    recentEvents,
  };
}

async function getDashboardOverview({ range = '7d' } = {}) {
  const startDate = getRangeStartDate(range);

  const [teamSummary, securitySummary, leadMetrics, campaignData, aiAgentData, callMetrics] =
    await Promise.all([
      getTeamSummary(),
      getSecuritySummary(startDate),
      getLiveLeadMetrics(startDate),
      getLiveCampaignOverview(startDate),
      getLiveAiAgentOverview(startDate),
      getLiveCallMetrics(startDate, range),
    ]);

  return {
    generatedAt: new Date().toISOString(),
    range,
    isSimulatedOnly: !LIVE_CALLING_ENABLED,
    moduleAvailability: {
      auth: true,
      leads: true,
      campaigns: true,
      aiAgents: true,
      calls: true,
    },
    kpis: {
      totalLeads: leadMetrics.totalLeads,
      totalCalls: callMetrics.totalCalls,
      connectedCalls: callMetrics.connectedCalls,
      interestedStudents: callMetrics.interestedStudents,
      convertedAdmissions: leadMetrics.convertedAdmissions,
      pendingFollowUps: callMetrics.pendingFollowUps,
    },
    callAnalytics: callMetrics.analytics,
    leadAnalytics: leadMetrics.analytics,
    campaignOverview: campaignData.overview,
    aiAgentOverview: aiAgentData.overview,
    recentActivities: {
      securityEvents: securitySummary.recentEvents,
      calls: callMetrics.recentCalls,
      leads: leadMetrics.recentLeads,
      campaigns: campaignData.recentEvents,
      aiAgents: aiAgentData.recentEvents,
    },
    teamSummary,
    securitySummary: securitySummary.authSummary,
  };
}

module.exports = {
  getDashboardOverview,
};
