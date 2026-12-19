const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const AiAgent = require('../models/AiAgent');
const KnowledgeSeries = require('../models/KnowledgeSeries');
const KnowledgeBase = require('../models/KnowledgeBase');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { ROLES } = require('../config/permissions');
const { summarizeCampaignsMembership } = require('./campaignService');
const { resolveAuditLogsAuthority } = require('./auditService');

function getRangeStartDate(range) {
  const now = new Date();
  if (range === 'today') {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    return startOfDay;
  }
  if (range === '7d') {
    return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }
  if (range === '30d') {
    return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  }
  return null;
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

function getUnavailableCallMetrics() {
  return {
    totalCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
    connectedCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
    interestedStudents: { available: false, value: null, requiredModule: 'AI Conversation & Calls' },
    pendingFollowUps: { available: false, value: null, requiredModule: 'Call History & Follow-ups' },
    analytics: {
      available: false,
      requiredModule: 'Calling & Telephony',
      callsByDay: [],
      connectionBreakdown: null,
      outcomes: [],
      avgDurationSec: null,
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

  const membershipMap = await summarizeCampaignsMembership(recentCampaigns.map((c) => c._id));

  const items = recentCampaigns.map((campaign) => {
    const counts = membershipMap.get(String(campaign._id)) || {
      totalSelectedLeads: 0,
      eligibleLeads: 0,
      excludedLeads: 0,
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
      completedCalls: null,
      remainingCalls: null,
      callStatsAvailable: false,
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

  const [teamSummary, securitySummary, leadMetrics, campaignData, aiAgentData] = await Promise.all([
    getTeamSummary(),
    getSecuritySummary(startDate),
    getLiveLeadMetrics(startDate),
    getLiveCampaignOverview(startDate),
    getLiveAiAgentOverview(startDate),
  ]);

  const callMetrics = getUnavailableCallMetrics();

  return {
    generatedAt: new Date().toISOString(),
    range,
    moduleAvailability: {
      auth: true,
      leads: true,
      campaigns: true,
      aiAgents: true,
      calls: false,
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
      calls: [],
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
