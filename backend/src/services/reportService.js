const ExcelJS = require('exceljs');
const Campaign = require('../models/Campaign');
const CallSession = require('../models/CallSession');
const Lead = require('../models/Lead');
const AiAgent = require('../models/AiAgent');
const { recordAuditLog } = require('./auditService');
const { summarizeCampaignsMembership } = require('./campaignService');
const {
  CONNECTED_TELEPHONY_STATES,
  computeCallAnalytics,
  getCampaignCallMetricsMap,
  buildActionablePendingFollowUpMongoQuery,
} = require('./callAnalyticsService');
const { sanitizeCellForExport, escapeCsvField } = require('../utils/spreadsheet');
const { CallingError, LIVE_CALLING_ENABLED } = require('../utils/callingCompliance');
const {
  redactPiiFromText,
  sanitizeCallingLogDetails,
} = require('../utils/callingPrivacy');
const { maskMobileNumber } = require('../utils/campaignEligibility');
const { getTodayCalendarDateKey, DEFAULT_TIMEZONE } = require('../utils/campaignSchedule');

const MAX_REPORT_EXPORT_ROWS = 5000;
const REPORT_EXPORT_BATCH_SIZE = 500;
const EXPORT_LIMIT_EXCEEDED = 'EXPORT_LIMIT_EXCEEDED';

function formatIstTimestampForExport(dateVal) {
  if (!dateVal) return '';
  const dt = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(dt)
    .replace(/\u202f/g, ' ');
}

function isSessionConnected(session) {
  return Boolean(
    session &&
      (CONNECTED_TELEPHONY_STATES.includes(session.telephonyState) || Boolean(session.answeredAt))
  );
}

function isSessionActionablePending(session) {
  if (!session) return false;
  const followUpStatus = session.followUpStatus || 'pending';
  if (followUpStatus === 'scheduled') return true;
  if (followUpStatus === 'pending') {
    return isSessionConnected(session) || Boolean(session.requiresHumanHandover);
  }
  return false;
}

function resolveSessionMaskedMobile(session, leadDoc) {
  if (session?.maskedMobile && session.maskedMobile !== '—') {
    return session.maskedMobile;
  }
  return maskMobileNumber(leadDoc?.normalizedMobile || '');
}

async function buildCampaignComparison({
  campaignId = null,
  agentId = null,
  startDate = null,
  endDate = null,
  includeSimulated = true,
  limit = 100,
} = {}) {
  const campaignQuery = campaignId ? { _id: campaignId } : {};
  const campaigns = await Campaign.find(campaignQuery)
    .select('_id name status language startDateKey endDateKey createdAt')
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  if (campaigns.length === 0) {
    return [];
  }

  const campaignIds = campaigns.map((c) => c._id);
  const [membershipMap, callMetricsMap] = await Promise.all([
    summarizeCampaignsMembership(campaignIds),
    getCampaignCallMetricsMap(campaignIds, {
      startDate,
      endDate,
      agentId,
      includeSimulated,
    }),
  ]);

  return campaigns.map((campaign) => {
    const key = String(campaign._id);
    const leads = membershipMap.get(key) || {
      totalSelectedLeads: 0,
      eligibleLeads: 0,
      excludedLeads: 0,
    };
    const calls = callMetricsMap.get(key) || {
      totalCalls: 0,
      completedCalls: 0,
      remainingCalls: 0,
      totalQueueItems: 0,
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

    return {
      campaignId: key,
      campaignName: campaign.name,
      status: campaign.status,
      language: campaign.language,
      startDateKey: campaign.startDateKey,
      endDateKey: campaign.endDateKey,
      totalLeads: leads.totalSelectedLeads,
      eligibleLeads: leads.eligibleLeads,
      excludedLeads: leads.excludedLeads,
      totalCalls: calls.totalCalls,
      totalAttempts: calls.totalAttempts,
      completedQueueCalls: calls.completedCalls,
      remainingQueueCalls: calls.remainingCalls,
      connectedCalls: calls.connectedCalls,
      eligibleTelephonySessions: calls.eligibleTelephonySessions,
      connectionRatePct: calls.connectionRatePct,
      dryRunCalls: calls.dryRunCalls,
      noAnswerCalls: calls.noAnswerCalls,
      busyCalls: calls.busyCalls,
      rejectedCalls: calls.rejectedCalls,
      failedOrInterruptedCalls: calls.failedOrInterruptedCalls,
      handoverCount: calls.handoverCount,
      optOutCount: calls.optOutCount,
      avgDurationSec: calls.avgDurationSec,
      durationSampleCount: calls.durationSampleCount,
      isSimulatedOnly: !LIVE_CALLING_ENABLED,
    };
  });
}

async function getReportsOverview({ query } = {}) {
  const analytics = await computeCallAnalytics({
    range: query.range === 'custom' ? 'all' : query.range,
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    campaignId: query.campaignId,
    agentId: query.agentId,
    includeSimulated: query.includeSimulated,
    includeBreakdowns: true,
  });

  const campaignComparison = await buildCampaignComparison({
    campaignId: query.campaignId,
    agentId: query.agentId,
    startDate: analytics.startDate,
    endDate: analytics.endDate,
    includeSimulated: query.includeSimulated,
  });

  return {
    generatedAt: new Date().toISOString(),
    isSimulatedOnly: !LIVE_CALLING_ENABLED,
    filters: {
      range: query.range,
      dateFrom: analytics.startDate ? analytics.startDate.toISOString() : null,
      dateTo: analytics.endDate ? analytics.endDate.toISOString() : null,
      campaignId: query.campaignId,
      agentId: query.agentId,
      includeSimulated: query.includeSimulated,
    },
    summary: analytics.summary,
    callsByDay: analytics.callsByDay,
    outcomeBreakdown: analytics.outcomeBreakdown,
    languageBreakdown: analytics.languageBreakdown,
    handoverOptOutStats: analytics.handoverOptOutStats,
    followUpBreakdown: analytics.followUpBreakdown,
    campaignComparison,
    agentComparison: analytics.agentComparison,
  };
}

function getExportColumnsForType(type) {
  if (type === 'calls') {
    return [
      'Session ID',
      'Campaign Name',
      'Student Name',
      'Masked Mobile',
      'Agent Name',
      'Execution Mode',
      'Simulated Only',
      'Telephony State',
      'Session Status',
      'Outcome',
      'Language',
      'Duration (Sec)',
      'Follow-Up Status',
      'Human Handover',
      'Opt-Out Detected',
      'Created At (IST)',
    ];
  }
  if (type === 'followups') {
    return [
      'Session ID',
      'Campaign Name',
      'Student Name',
      'Masked Mobile',
      'Follow-Up Status',
      'Actionable Pending',
      'Human Handover',
      'Handover Reason',
      'Follow-Up Notes',
      'Follow-Up Updated At (IST)',
      'Created At (IST)',
      'Simulated Only',
    ];
  }
  return [
    'Campaign ID',
    'Campaign Name',
    'Status',
    'Language',
    'Start Date',
    'End Date',
    'Total Selected Leads',
    'Eligible Leads',
    'Excluded Leads',
    'Queue Completed Calls',
    'Queue Remaining Calls',
    'Session Calls',
    'Connected Calls',
    'Connection Rate (%)',
    'Avg Duration (Sec)',
    'Simulated Only',
  ];
}

async function hydrateBatchReferences(sessions) {
  const leadIds = [...new Set(sessions.map((s) => String(s.leadId)).filter(Boolean))];
  const campaignIds = [...new Set(sessions.map((s) => String(s.campaignId)).filter(Boolean))];
  const agentIds = [...new Set(sessions.map((s) => String(s.agentId)).filter(Boolean))];

  const [leads, campaigns, agents] = await Promise.all([
    leadIds.length > 0
      ? Lead.find({ _id: { $in: leadIds } }).select('_id studentName normalizedMobile').lean()
      : Promise.resolve([]),
    campaignIds.length > 0
      ? Campaign.find({ _id: { $in: campaignIds } }).select('_id name').lean()
      : Promise.resolve([]),
    agentIds.length > 0
      ? AiAgent.find({ _id: { $in: agentIds } }).select('_id name').lean()
      : Promise.resolve([]),
  ]);

  return {
    leadMap: new Map(leads.map((d) => [String(d._id), d])),
    campaignMap: new Map(campaigns.map((d) => [String(d._id), d])),
    agentMap: new Map(agents.map((d) => [String(d._id), d])),
  };
}

function buildSafeSessionExportRow(type, session, { leadMap, campaignMap, agentMap }) {
  const leadDoc = leadMap.get(String(session.leadId));
  const campaignDoc = campaignMap.get(String(session.campaignId));
  const agentDoc = agentMap.get(String(session.agentId));
  const maskedMobile = resolveSessionMaskedMobile(session, leadDoc);
  const simulatedLabel = session.isSimulated === false ? 'No' : 'Yes';

  if (type === 'calls') {
    return [
      String(session._id),
      campaignDoc?.name || '—',
      leadDoc?.studentName || '—',
      maskedMobile,
      agentDoc?.name || '—',
      session.executionMode || '',
      simulatedLabel,
      session.telephonyState || 'not_applicable',
      session.status || '',
      session.outcome || '',
      session.conversationLanguage || '',
      session.durationSeconds ?? '',
      session.followUpStatus || 'pending',
      session.requiresHumanHandover ? 'Yes' : 'No',
      session.optOutDetected ? 'Yes' : 'No',
      formatIstTimestampForExport(session.createdAt),
    ];
  }

  return [
    String(session._id),
    campaignDoc?.name || '—',
    leadDoc?.studentName || '—',
    maskedMobile,
    session.followUpStatus || 'pending',
    isSessionActionablePending(session) ? 'Yes' : 'No',
    session.requiresHumanHandover ? 'Yes' : 'No',
    redactPiiFromText(session.handoverReason || ''),
    redactPiiFromText(session.followUpNotes || ''),
    formatIstTimestampForExport(session.followUpUpdatedAt),
    formatIstTimestampForExport(session.createdAt),
    simulatedLabel,
  ];
}

function buildCampaignExportRow(campaign, membershipMap, callMetricsMap) {
  const key = String(campaign._id);
  const leads = membershipMap.get(key) || {
    totalSelectedLeads: 0,
    eligibleLeads: 0,
    excludedLeads: 0,
  };
  const calls = callMetricsMap.get(key) || {
    totalCalls: 0,
    completedCalls: 0,
    remainingCalls: 0,
    connectedCalls: 0,
    connectionRatePct: 0,
    avgDurationSec: null,
  };

  return [
    key,
    campaign.name || '',
    campaign.status || '',
    campaign.language || '',
    campaign.startDateKey || '',
    campaign.endDateKey || '',
    leads.totalSelectedLeads,
    leads.eligibleLeads,
    leads.excludedLeads,
    calls.completedCalls,
    calls.remainingCalls,
    calls.totalCalls,
    calls.connectedCalls,
    calls.connectionRatePct,
    calls.avgDurationSec ?? '',
    !LIVE_CALLING_ENABLED ? 'Yes' : 'No',
  ];
}

function buildExportLimitError(matchingRows) {
  return new CallingError(
    `Export exceeds maximum limit of ${MAX_REPORT_EXPORT_ROWS} rows (${matchingRows} matched). Narrow your filters and retry.`,
    {
      statusCode: 400,
      code: EXPORT_LIMIT_EXCEEDED,
      extra: {
        maxRows: MAX_REPORT_EXPORT_ROWS,
        matchingRows,
      },
    }
  );
}

/**
 * Generates bounded CSV/XLSX reports (<= 5,000 rows), preventing formula injection,
 * excluding raw phones/hashes/tokens/transcripts, and recording audit logs on success.
 */
async function exportReports({ query, actor, req } = {}) {
  const { startDate, endDate, sessionMatch } = await computeCallAnalytics({
    range: query.range === 'custom' ? 'all' : query.range,
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    campaignId: query.campaignId,
    agentId: query.agentId,
    includeSimulated: query.includeSimulated,
    includeBreakdowns: false,
  });

  let totalMatchingRows = 0;
  let followUpMatch = null;
  let campaignMatch = null;

  if (query.type === 'calls') {
    totalMatchingRows = await CallSession.countDocuments(sessionMatch);
  } else if (query.type === 'followups') {
    followUpMatch = {
      ...sessionMatch,
      $or: [
        buildActionablePendingFollowUpMongoQuery(),
        { followUpStatus: 'completed' },
      ],
    };
    totalMatchingRows = await CallSession.countDocuments(followUpMatch);
  } else {
    campaignMatch = query.campaignId ? { _id: query.campaignId } : {};
    totalMatchingRows = await Campaign.countDocuments(campaignMatch);
  }

  if (totalMatchingRows > MAX_REPORT_EXPORT_ROWS) {
    throw buildExportLimitError(totalMatchingRows);
  }

  const columns = getExportColumnsForType(query.type);
  const isCsv = query.format === 'csv';
  const csvLines = isCsv ? [columns.map(escapeCsvField).join(',')] : null;
  const workbook = isCsv ? null : new ExcelJS.Workbook();
  const worksheet = workbook
    ? workbook.addWorksheet(`WeGrow_${query.type}_Simulated`, {
        views: [{ state: 'frozen', ySplit: 1 }],
      })
    : null;

  if (worksheet) {
    worksheet.addRow(columns.map((header) => sanitizeCellForExport(header)));
  }

  const appendRow = (rawRow) => {
    const safeRow = rawRow.map((cell) => sanitizeCellForExport(cell));
    if (isCsv) {
      csvLines.push(safeRow.map(escapeCsvField).join(','));
    } else {
      worksheet.addRow(safeRow);
    }
  };

  let exportedCount = 0;

  async function streamBoundedCursor(cursor, flushBatch) {
    let batch = [];
    let seenCount = 0;
    try {
      for await (const doc of cursor) {
        seenCount += 1;
        if (seenCount > MAX_REPORT_EXPORT_ROWS) {
          throw buildExportLimitError(seenCount);
        }
        batch.push(doc);
        if (batch.length >= REPORT_EXPORT_BATCH_SIZE) {
          await flushBatch(batch);
          batch = [];
        }
      }
      if (batch.length > 0) {
        await flushBatch(batch);
      }
    } finally {
      await cursor.close().catch(() => {});
    }
  }

  if (query.type === 'calls' || query.type === 'followups') {
    const activeMatch = query.type === 'calls' ? sessionMatch : followUpMatch;
    const cursor = CallSession.find(activeMatch)
      .select(
        '_id campaignId leadId agentId maskedMobile executionMode isSimulated telephonyState status outcome conversationLanguage durationSeconds followUpStatus followUpNotes followUpUpdatedAt requiresHumanHandover handoverReason optOutDetected answeredAt createdAt'
      )
      .sort({ createdAt: -1 })
      .limit(MAX_REPORT_EXPORT_ROWS + 1)
      .lean()
      .cursor({ batchSize: REPORT_EXPORT_BATCH_SIZE });

    await streamBoundedCursor(cursor, async (batch) => {
      const refs = await hydrateBatchReferences(batch);
      for (const session of batch) {
        appendRow(buildSafeSessionExportRow(query.type, session, refs));
        exportedCount += 1;
      }
    });
  } else {
    const cursor = Campaign.find(campaignMatch)
      .select('_id name status language startDateKey endDateKey createdAt')
      .sort({ createdAt: -1 })
      .limit(MAX_REPORT_EXPORT_ROWS + 1)
      .lean()
      .cursor({ batchSize: REPORT_EXPORT_BATCH_SIZE });

    await streamBoundedCursor(cursor, async (batch) => {
      const ids = batch.map((c) => c._id);
      const [membershipMap, callMetricsMap] = await Promise.all([
        summarizeCampaignsMembership(ids),
        getCampaignCallMetricsMap(ids, {
          startDate,
          endDate,
          agentId: query.agentId,
          includeSimulated: query.includeSimulated,
        }),
      ]);
      for (const campaign of batch) {
        appendRow(buildCampaignExportRow(campaign, membershipMap, callMetricsMap));
        exportedCount += 1;
      }
    });
  }

  const dateStamp = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const filename = `wegrow-${query.type}-report-${dateStamp}.${query.format}`;
  const buffer = isCsv
    ? Buffer.from(csvLines.join('\r\n'), 'utf8')
    : Buffer.from(await workbook.xlsx.writeBuffer());
  const contentType = isCsv
    ? 'text/csv; charset=utf-8'
    : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  await recordAuditLog({
    req,
    actor,
    action: 'REPORT_EXPORTED',
    resourceType: 'report',
    resourceId: null,
    status: 'success',
    details: sanitizeCallingLogDetails({
      format: query.format,
      type: query.type,
      rowCount: exportedCount,
      isSimulatedOnly: !LIVE_CALLING_ENABLED,
      filters: {
        range: query.range,
        dateFrom: startDate ? startDate.toISOString() : null,
        dateTo: endDate ? endDate.toISOString() : null,
        campaignId: query.campaignId,
        agentId: query.agentId,
        includeSimulated: query.includeSimulated,
      },
    }),
  });

  return {
    filename,
    contentType,
    buffer,
    rowCount: exportedCount,
  };
}

module.exports = {
  MAX_REPORT_EXPORT_ROWS,
  REPORT_EXPORT_BATCH_SIZE,
  EXPORT_LIMIT_EXCEEDED,
  getReportsOverview,
  exportReports,
};
