const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { ROLES } = require('../config/permissions');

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

async function getSecuritySummary(startDate) {
  const dateFilter = startDate ? { createdAt: { $gte: startDate } } : {};

  const [loginSuccessCount, loginFailedCount, accessDeniedCount, totalEventsInRange, recentEvents] =
    await Promise.all([
      AuditLog.countDocuments({ ...dateFilter, action: 'LOGIN_SUCCESS', status: 'success' }),
      AuditLog.countDocuments({ ...dateFilter, action: 'LOGIN_FAILED', status: 'failure' }),
      AuditLog.countDocuments({ ...dateFilter, action: 'ACCESS_DENIED', status: 'failure' }),
      AuditLog.countDocuments(dateFilter),
      AuditLog.find(dateFilter)
        .select('action status actorEmail actorRole resourceType createdAt')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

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

// Future module provider stubs (intentionally return available: false without fake numbers)
function getUnavailableLeadMetrics() {
  return {
    totalLeads: { available: false, value: null, requiredModule: 'Lead Management' },
    convertedAdmissions: { available: false, value: null, requiredModule: 'Lead Management' },
    analytics: {
      available: false,
      requiredModule: 'Lead Management',
      byStatus: [],
      bySource: [],
      byCourse: [],
      conversionSummary: null,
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

function getUnavailableCampaignOverview() {
  return {
    available: false,
    requiredModule: 'Campaign Management',
    items: [],
  };
}

async function getDashboardOverview({ range = '7d' } = {}) {
  const startDate = getRangeStartDate(range);

  const [teamSummary, securitySummary] = await Promise.all([
    getTeamSummary(),
    getSecuritySummary(startDate),
  ]);

  const leadMetrics = getUnavailableLeadMetrics();
  const callMetrics = getUnavailableCallMetrics();
  const campaignOverview = getUnavailableCampaignOverview();

  return {
    generatedAt: new Date().toISOString(),
    range,
    moduleAvailability: {
      auth: true,
      leads: false,
      campaigns: false,
      aiAgents: false,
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
    campaignOverview,
    recentActivities: {
      securityEvents: securitySummary.recentEvents,
      calls: [],
      leads: [],
      campaigns: [],
    },
    teamSummary,
    securitySummary: securitySummary.authSummary,
  };
}

module.exports = {
  getDashboardOverview,
};
