const mongoose = require('mongoose');
const CallSession = require('../models/CallSession');
const CallAttempt = require('../models/CallAttempt');
const CallQueue = require('../models/CallQueue');
const ConversationTurn = require('../models/ConversationTurn');
const Campaign = require('../models/Campaign');
const AiAgent = require('../models/AiAgent');
const { DEFAULT_TIMEZONE, getTodayCalendarDateKey } = require('../utils/campaignSchedule');
const { LIVE_CALLING_ENABLED } = require('../utils/callingCompliance');

const CONNECTED_TELEPHONY_STATES = Object.freeze([
  'answered',
  'in_progress',
  'handover',
  'opted_out',
  'completed',
]);

const OUTCOME_BUCKET_DEFS = Object.freeze([
  { key: 'connected', label: 'Connected' },
  { key: 'no_answer', label: 'No Answer' },
  { key: 'busy', label: 'Busy' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'failed', label: 'Failed' },
  { key: 'cancelled', label: 'Cancelled' },
  { key: 'interrupted', label: 'Interrupted' },
  { key: 'other_not_applicable', label: 'Other / Not Applicable' },
]);

function getIstTodayStartDate(now = new Date()) {
  const todayKey = getTodayCalendarDateKey(DEFAULT_TIMEZONE, now);
  return new Date(`${todayKey}T00:00:00.000+05:30`);
}

function resolveDateBounds({ range = '7d', dateFrom = null, dateTo = null } = {}, now = new Date()) {
  if (dateFrom || dateTo) {
    return {
      startDate: dateFrom || null,
      endDate: dateTo || null,
    };
  }
  if (range === 'today') {
    return { startDate: getIstTodayStartDate(now), endDate: null };
  }
  if (range === '7d') {
    return { startDate: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), endDate: null };
  }
  if (range === '30d') {
    return { startDate: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), endDate: null };
  }
  return { startDate: null, endDate: null };
}

function buildConnectedMongoQuery() {
  return {
    $or: [
      { telephonyState: { $in: CONNECTED_TELEPHONY_STATES } },
      { answeredAt: { $ne: null } },
    ],
  };
}

function buildActionablePendingFollowUpMongoQuery() {
  return {
    $or: [
      { followUpStatus: 'scheduled' },
      {
        followUpStatus: 'pending',
        $or: [
          { telephonyState: { $in: CONNECTED_TELEPHONY_STATES } },
          { answeredAt: { $ne: null } },
          { requiresHumanHandover: true },
        ],
      },
    ],
  };
}

function buildConnectedExpr() {
  return {
    $or: [
      { $in: ['$telephonyState', CONNECTED_TELEPHONY_STATES] },
      { $ne: ['$answeredAt', null] },
    ],
  };
}

function buildDryRunExpr() {
  return {
    $or: [
      { $eq: ['$executionMode', 'compliance_dry_run'] },
      { $eq: ['$outcome', 'prepared_dry_run'] },
    ],
  };
}

function buildEligibleTelephonyExpr() {
  return {
    $and: [
      { $ne: ['$executionMode', 'compliance_dry_run'] },
      { $ne: ['$telephonyState', 'not_applicable'] },
      { $ne: ['$status', 'blocked'] },
      { $not: { $in: ['$outcome', ['prepared_dry_run', 'blocked_compliance']] } },
    ],
  };
}

function buildValidDurationExpr(connectedExpr) {
  return {
    $and: [
      connectedExpr,
      { $ne: ['$executionMode', 'compliance_dry_run'] },
      { $not: { $in: ['$status', ['prepared', 'blocked']] } },
      { $ne: ['$endedAt', null] },
      { $ne: ['$durationSeconds', null] },
      { $gte: ['$durationSeconds', 0] },
    ],
  };
}

function buildActionablePendingFollowUpExpr(connectedExpr) {
  return {
    $or: [
      { $eq: ['$followUpStatus', 'scheduled'] },
      {
        $and: [
          { $eq: [{ $ifNull: ['$followUpStatus', 'pending'] }, 'pending'] },
          {
            $or: [connectedExpr, { $eq: ['$requiresHumanHandover', true] }],
          },
        ],
      },
    ],
  };
}

function buildOutcomeBucketSwitchExpr(connectedExpr) {
  return {
    $switch: {
      branches: [
        { case: connectedExpr, then: 'connected' },
        { case: { $eq: ['$telephonyState', 'no_answer'] }, then: 'no_answer' },
        { case: { $eq: ['$telephonyState', 'busy'] }, then: 'busy' },
        { case: { $eq: ['$telephonyState', 'rejected'] }, then: 'rejected' },
        {
          case: {
            $or: [
              { $eq: ['$telephonyState', 'cancelled'] },
              { $eq: ['$status', 'cancelled'] },
            ],
          },
          then: 'cancelled',
        },
        {
          case: {
            $or: [
              { $eq: ['$telephonyState', 'interrupted'] },
              { $eq: ['$status', 'interrupted'] },
            ],
          },
          then: 'interrupted',
        },
        {
          case: {
            $or: [
              { $eq: ['$telephonyState', 'failed'] },
              { $eq: ['$status', 'failed'] },
            ],
          },
          then: 'failed',
        },
      ],
      default: 'other_not_applicable',
    },
  };
}

function buildSessionMatchFilter({
  startDate = null,
  endDate = null,
  campaignId = null,
  agentId = null,
  includeSimulated = true,
} = {}) {
  const match = {};
  if (startDate || endDate) {
    match.createdAt = {
      ...(startDate ? { $gte: startDate } : {}),
      ...(endDate ? { $lte: endDate } : {}),
    };
  }
  if (campaignId) {
    match.campaignId = new mongoose.Types.ObjectId(String(campaignId));
  }
  if (agentId) {
    match.agentId = new mongoose.Types.ObjectId(String(agentId));
  }
  if (includeSimulated === false) {
    match.isSimulated = false;
  }
  return match;
}

function buildSessionLookupMatchExpr(sessionMatch) {
  const nestedMatch = {};
  if (sessionMatch.createdAt) {
    nestedMatch['session.createdAt'] = sessionMatch.createdAt;
  }
  if (sessionMatch.campaignId) {
    nestedMatch['session.campaignId'] = sessionMatch.campaignId;
  }
  if (sessionMatch.agentId) {
    nestedMatch['session.agentId'] = sessionMatch.agentId;
  }
  if (Object.prototype.hasOwnProperty.call(sessionMatch, 'isSimulated')) {
    nestedMatch['session.isSimulated'] = sessionMatch.isSimulated;
  }
  return nestedMatch;
}

function computePct(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

function computeAvgDuration(durationSum, sampleCount) {
  if (!sampleCount || sampleCount <= 0) return null;
  return Number((durationSum / sampleCount).toFixed(1));
}

/**
 * Computes interested students count using distinct leadId whose latest applicable
 * ConversationTurn.outcomeSummary (high/medium/low/none) is high or medium,
 * plus distinct sessions requesting callbacks.
 */
async function computeConversationOutcomeStats(sessionMatch) {
  const baseTurnMatch = {
    role: 'assistant',
  };
  if (sessionMatch.campaignId) {
    baseTurnMatch.campaignId = sessionMatch.campaignId;
  }

  const sessionLookupMatch = buildSessionLookupMatchExpr(sessionMatch);

  const [interestedAgg, callbackAgg] = await Promise.all([
    ConversationTurn.aggregate([
      {
        $match: {
          ...baseTurnMatch,
          'outcomeSummary.interestLevel': { $in: ['high', 'medium', 'low', 'none'] },
        },
      },
      {
        $lookup: {
          from: CallSession.collection.name,
          localField: 'callSessionId',
          foreignField: '_id',
          as: 'session',
        },
      },
      { $unwind: '$session' },
      ...(Object.keys(sessionLookupMatch).length > 0 ? [{ $match: sessionLookupMatch }] : []),
      { $sort: { 'session.createdAt': -1, createdAt: -1, turnSequence: -1 } },
      {
        $group: {
          _id: '$leadId',
          latestInterestLevel: { $first: '$outcomeSummary.interestLevel' },
        },
      },
      {
        $match: {
          latestInterestLevel: { $in: ['high', 'medium'] },
        },
      },
      { $count: 'count' },
    ]),
    ConversationTurn.aggregate([
      {
        $match: {
          ...baseTurnMatch,
          'outcomeSummary.callbackRequested': true,
        },
      },
      {
        $lookup: {
          from: CallSession.collection.name,
          localField: 'callSessionId',
          foreignField: '_id',
          as: 'session',
        },
      },
      { $unwind: '$session' },
      ...(Object.keys(sessionLookupMatch).length > 0 ? [{ $match: sessionLookupMatch }] : []),
      { $group: { _id: '$callSessionId' } },
      { $count: 'count' },
    ]),
  ]);

  return {
    interestedStudents: interestedAgg[0]?.count || 0,
    callbackRequestedCount: callbackAgg[0]?.count || 0,
  };
}

/**
 * Counts CallAttempt documents matching report/dashboard filters separately from CallSession.
 */
async function countMatchingCallAttempts({
  startDate = null,
  endDate = null,
  campaignId = null,
  agentId = null,
  includeSimulated = true,
} = {}) {
  if (includeSimulated === false && !LIVE_CALLING_ENABLED) {
    return 0;
  }

  const attemptMatch = {};
  if (startDate || endDate) {
    attemptMatch.createdAt = {
      ...(startDate ? { $gte: startDate } : {}),
      ...(endDate ? { $lte: endDate } : {}),
    };
  }
  if (campaignId) {
    attemptMatch.campaignId = new mongoose.Types.ObjectId(String(campaignId));
  }
  if (agentId) {
    attemptMatch.agentId = new mongoose.Types.ObjectId(String(agentId));
  }

  return CallAttempt.countDocuments(attemptMatch);
}

/**
 * Aggregates CallQueue (completed vs ACTIVE_QUEUE_STATUSES) and CallSession call outcomes
 * per campaignId without inflating metrics across retry attempts.
 */
async function getCampaignCallMetricsMap(
  campaignIds = [],
  { startDate = null, endDate = null, agentId = null, includeSimulated = true } = {}
) {
  const objectIds = campaignIds
    .filter((id) => mongoose.isValidObjectId(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));

  const resultMap = new Map();
  if (objectIds.length === 0) {
    return resultMap;
  }

  const connectedExpr = buildConnectedExpr();
  const dryRunExpr = buildDryRunExpr();
  const eligibleTelephonyExpr = buildEligibleTelephonyExpr();
  const validDurationExpr = buildValidDurationExpr(connectedExpr);
  const bucketExpr = buildOutcomeBucketSwitchExpr(connectedExpr);

  const sessionMatch = {
    campaignId: { $in: objectIds },
  };
  if (startDate || endDate) {
    sessionMatch.createdAt = {
      ...(startDate ? { $gte: startDate } : {}),
      ...(endDate ? { $lte: endDate } : {}),
    };
  }
  if (agentId) {
    sessionMatch.agentId = new mongoose.Types.ObjectId(String(agentId));
  }
  if (includeSimulated === false) {
    sessionMatch.isSimulated = false;
  }

  const attemptMatch = { campaignId: { $in: objectIds } };
  if (sessionMatch.createdAt) {
    attemptMatch.createdAt = sessionMatch.createdAt;
  }
  if (agentId) {
    attemptMatch.agentId = sessionMatch.agentId;
  }

  const queueMatch = { campaignId: { $in: objectIds } };
  if (agentId) {
    queueMatch.agentId = sessionMatch.agentId;
  }

  const [queueAgg, sessionAgg, attemptAgg] = await Promise.all([
    CallQueue.aggregate([
      { $match: queueMatch },
      {
        $group: {
          _id: '$campaignId',
          totalQueueItems: { $sum: 1 },
          completedCalls: {
            $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] },
          },
          remainingCalls: {
            $sum: { $cond: [{ $in: ['$status', CallQueue.ACTIVE_QUEUE_STATUSES] }, 1, 0] },
          },
          failedQueueCalls: {
            $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] },
          },
          cancelledQueueCalls: {
            $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] },
          },
        },
      },
    ]),
    CallSession.aggregate([
      { $match: sessionMatch },
      {
        $project: {
          campaignId: 1,
          isConnected: connectedExpr,
          isDryRun: dryRunExpr,
          isEligibleTelephony: eligibleTelephonyExpr,
          isValidDuration: validDurationExpr,
          durationSeconds: 1,
          bucket: bucketExpr,
          requiresHumanHandover: 1,
          optOutDetected: 1,
          telephonyState: 1,
        },
      },
      {
        $group: {
          _id: '$campaignId',
          totalCalls: { $sum: 1 },
          connectedCalls: { $sum: { $cond: ['$isConnected', 1, 0] } },
          eligibleTelephonySessions: { $sum: { $cond: ['$isEligibleTelephony', 1, 0] } },
          dryRunCalls: { $sum: { $cond: ['$isDryRun', 1, 0] } },
          noAnswerCalls: { $sum: { $cond: [{ $eq: ['$bucket', 'no_answer'] }, 1, 0] } },
          busyCalls: { $sum: { $cond: [{ $eq: ['$bucket', 'busy'] }, 1, 0] } },
          rejectedCalls: { $sum: { $cond: [{ $eq: ['$bucket', 'rejected'] }, 1, 0] } },
          failedOrInterruptedCalls: {
            $sum: {
              $cond: [{ $in: ['$bucket', ['failed', 'cancelled', 'interrupted']] }, 1, 0],
            },
          },
          handoverCount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$requiresHumanHandover', true] },
                    { $eq: ['$telephonyState', 'handover'] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          optOutCount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$optOutDetected', true] },
                    { $eq: ['$telephonyState', 'opted_out'] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          durationSum: { $sum: { $cond: ['$isValidDuration', '$durationSeconds', 0] } },
          durationSampleCount: { $sum: { $cond: ['$isValidDuration', 1, 0] } },
        },
      },
    ]),
    includeSimulated === false && !LIVE_CALLING_ENABLED
      ? Promise.resolve([])
      : CallAttempt.aggregate([
          { $match: attemptMatch },
          { $group: { _id: '$campaignId', totalAttempts: { $sum: 1 } } },
        ]),
  ]);

  const queueMap = new Map(queueAgg.map((row) => [String(row._id), row]));
  const sessionMap = new Map(sessionAgg.map((row) => [String(row._id), row]));
  const attemptMap = new Map(attemptAgg.map((row) => [String(row._id), row]));

  for (const objId of objectIds) {
    const key = String(objId);
    const q = queueMap.get(key);
    const s = sessionMap.get(key);
    const a = attemptMap.get(key);

    const totalCalls = s?.totalCalls || 0;
    const connectedCalls = s?.connectedCalls || 0;
    const eligibleTelephonySessions = s?.eligibleTelephonySessions || 0;
    const durationSampleCount = s?.durationSampleCount || 0;

    resultMap.set(key, {
      available: true,
      isSimulatedOnly: !LIVE_CALLING_ENABLED,
      requiredModule: 'Calling & Telephony',
      totalCalls,
      completedCalls: q?.completedCalls || 0,
      remainingCalls: q?.remainingCalls || 0,
      totalQueueItems: q?.totalQueueItems || 0,
      failedQueueCalls: q?.failedQueueCalls || 0,
      cancelledQueueCalls: q?.cancelledQueueCalls || 0,
      totalAttempts: a?.totalAttempts || 0,
      connectedCalls,
      eligibleTelephonySessions,
      connectionRatePct: computePct(connectedCalls, eligibleTelephonySessions),
      dryRunCalls: s?.dryRunCalls || 0,
      noAnswerCalls: s?.noAnswerCalls || 0,
      busyCalls: s?.busyCalls || 0,
      rejectedCalls: s?.rejectedCalls || 0,
      failedOrInterruptedCalls: s?.failedOrInterruptedCalls || 0,
      handoverCount: s?.handoverCount || 0,
      optOutCount: s?.optOutCount || 0,
      avgDurationSec: computeAvgDuration(s?.durationSum || 0, durationSampleCount),
      durationSampleCount,
    });
  }

  return resultMap;
}

/**
 * Shared call analytics aggregation powering both GET /api/reports/overview
 * and GET /api/dashboard/overview so metric definitions stay identical.
 */
async function computeCallAnalytics({
  range = '7d',
  dateFrom = null,
  dateTo = null,
  campaignId = null,
  agentId = null,
  includeSimulated = true,
  includeBreakdowns = true,
} = {}) {
  const { startDate, endDate } = resolveDateBounds({ range, dateFrom, dateTo });
  const sessionMatch = buildSessionMatchFilter({
    startDate,
    endDate,
    campaignId,
    agentId,
    includeSimulated,
  });

  const connectedExpr = buildConnectedExpr();
  const dryRunExpr = buildDryRunExpr();
  const eligibleTelephonyExpr = buildEligibleTelephonyExpr();
  const validDurationExpr = buildValidDurationExpr(connectedExpr);
  const actionablePendingExpr = buildActionablePendingFollowUpExpr(connectedExpr);
  const bucketExpr = buildOutcomeBucketSwitchExpr(connectedExpr);

  const sessionFacetPipeline = [
    { $match: sessionMatch },
    {
      $project: {
        campaignId: 1,
        agentId: 1,
        createdAt: 1,
        status: 1,
        outcome: 1,
        telephonyState: 1,
        executionMode: 1,
        followUpStatus: { $ifNull: ['$followUpStatus', 'pending'] },
        requiresHumanHandover: 1,
        optOutDetected: 1,
        ambiguousRefusalDetected: 1,
        durationSeconds: 1,
        isConnected: connectedExpr,
        isDryRun: dryRunExpr,
        isEligibleTelephony: eligibleTelephonyExpr,
        isValidDuration: validDurationExpr,
        isActionablePendingFollowUp: actionablePendingExpr,
        bucket: bucketExpr,
        dateKey: {
          $dateToString: {
            format: '%Y-%m-%d',
            date: '$createdAt',
            timezone: DEFAULT_TIMEZONE,
          },
        },
      },
    },
    {
      $facet: {
        summary: [
          {
            $group: {
              _id: null,
              totalCalls: { $sum: 1 },
              connectedCalls: { $sum: { $cond: ['$isConnected', 1, 0] } },
              eligibleTelephonySessions: { $sum: { $cond: ['$isEligibleTelephony', 1, 0] } },
              dryRunCalls: { $sum: { $cond: ['$isDryRun', 1, 0] } },
              simulatedProviderCalls: {
                $sum: { $cond: [{ $eq: ['$executionMode', 'simulated_fastapi'] }, 1, 0] },
              },
              handoverCount: {
                $sum: {
                  $cond: [
                    {
                      $or: [
                        { $eq: ['$requiresHumanHandover', true] },
                        { $eq: ['$telephonyState', 'handover'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              optOutCount: {
                $sum: {
                  $cond: [
                    {
                      $or: [
                        { $eq: ['$optOutDetected', true] },
                        { $eq: ['$telephonyState', 'opted_out'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              ambiguousRefusalCount: {
                $sum: { $cond: [{ $eq: ['$ambiguousRefusalDetected', true] }, 1, 0] },
              },
              actionablePendingFollowUps: {
                $sum: { $cond: ['$isActionablePendingFollowUp', 1, 0] },
              },
              durationSum: { $sum: { $cond: ['$isValidDuration', '$durationSeconds', 0] } },
              durationSampleCount: { $sum: { $cond: ['$isValidDuration', 1, 0] } },
            },
          },
        ],
        callsByDay: [
          {
            $group: {
              _id: '$dateKey',
              totalCalls: { $sum: 1 },
              connectedCalls: { $sum: { $cond: ['$isConnected', 1, 0] } },
              noAnswerCalls: {
                $sum: { $cond: [{ $eq: ['$bucket', 'no_answer'] }, 1, 0] },
              },
              failedCalls: {
                $sum: {
                  $cond: [
                    { $in: ['$bucket', ['busy', 'rejected', 'failed', 'cancelled', 'interrupted']] },
                    1,
                    0,
                  ],
                },
              },
              dryRunCalls: { $sum: { $cond: ['$isDryRun', 1, 0] } },
            },
          },
          { $sort: { _id: 1 } },
        ],
        outcomeBuckets: [{ $group: { _id: '$bucket', count: { $sum: 1 } } }],
        byTelephonyState: [
          { $group: { _id: '$telephonyState', count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
        byOutcome: [
          { $group: { _id: '$outcome', count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
        bySessionStatus: [
          { $group: { _id: '$status', count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
        followUpByStatus: [{ $group: { _id: '$followUpStatus', count: { $sum: 1 } } }],
        ...(includeBreakdowns
          ? {
              byAgent: [
                {
                  $group: {
                    _id: '$agentId',
                    totalCalls: { $sum: 1 },
                    connectedCalls: { $sum: { $cond: ['$isConnected', 1, 0] } },
                    eligibleTelephonySessions: {
                      $sum: { $cond: ['$isEligibleTelephony', 1, 0] },
                    },
                    dryRunCalls: { $sum: { $cond: ['$isDryRun', 1, 0] } },
                    handoverCount: {
                      $sum: {
                        $cond: [
                          {
                            $or: [
                              { $eq: ['$requiresHumanHandover', true] },
                              { $eq: ['$telephonyState', 'handover'] },
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    optOutCount: {
                      $sum: {
                        $cond: [
                          {
                            $or: [
                              { $eq: ['$optOutDetected', true] },
                              { $eq: ['$telephonyState', 'opted_out'] },
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    durationSum: {
                      $sum: { $cond: ['$isValidDuration', '$durationSeconds', 0] },
                    },
                    durationSampleCount: {
                      $sum: { $cond: ['$isValidDuration', 1, 0] },
                    },
                  },
                },
                {
                  $lookup: {
                    from: AiAgent.collection.name,
                    localField: '_id',
                    foreignField: '_id',
                    as: 'agent',
                  },
                },
                {
                  $unwind: {
                    path: '$agent',
                    preserveNullAndEmptyArrays: true,
                  },
                },
                { $sort: { totalCalls: -1, _id: 1 } },
              ],
            }
          : {}),
      },
    },
  ];

  const languagePipeline = includeBreakdowns
    ? [
        { $match: sessionMatch },
        {
          $lookup: {
            from: Campaign.collection.name,
            localField: 'campaignId',
            foreignField: '_id',
            pipeline: [{ $project: { language: 1 } }],
            as: 'campaign',
          },
        },
        { $unwind: { path: '$campaign', preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: ConversationTurn.collection.name,
            localField: '_id',
            foreignField: 'callSessionId',
            pipeline: [
              { $match: { language: { $ne: null } } },
              { $sort: { turnSequence: -1 } },
              { $limit: 1 },
              { $project: { language: 1 } },
            ],
            as: 'latestTurn',
          },
        },
        { $unwind: { path: '$latestTurn', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            isConnected: connectedExpr,
            resolvedLanguage: {
              $let: {
                vars: {
                  sessionLang: { $ifNull: ['$conversationLanguage', ''] },
                  turnLang: { $ifNull: ['$latestTurn.language', ''] },
                  campaignLang: { $ifNull: ['$campaign.language', ''] },
                  hasTurns: { $gt: [{ $ifNull: ['$simulatedTurnCount', 0] }, 0] },
                },
                in: {
                  $switch: {
                    branches: [
                      {
                        case: {
                          $and: [
                            { $ne: ['$$sessionLang', ''] },
                            { $or: ['$$hasTurns', { $ne: ['$$sessionLang', 'ta-en'] }] },
                          ],
                        },
                        then: '$$sessionLang',
                      },
                      { case: { $ne: ['$$turnLang', ''] }, then: '$$turnLang' },
                      { case: { $ne: ['$$campaignLang', ''] }, then: '$$campaignLang' },
                      { case: { $ne: ['$$sessionLang', ''] }, then: '$$sessionLang' },
                    ],
                    default: 'unknown',
                  },
                },
              },
            },
          },
        },
        {
          $group: {
            _id: '$resolvedLanguage',
            count: { $sum: 1 },
            connectedCalls: { $sum: { $cond: ['$isConnected', 1, 0] } },
          },
        },
        { $sort: { count: -1, _id: 1 } },
      ]
    : null;

  const [facetResults, totalCallAttempts, conversationStats, languageAgg] = await Promise.all([
    CallSession.aggregate(sessionFacetPipeline),
    countMatchingCallAttempts({ startDate, endDate, campaignId, agentId, includeSimulated }),
    computeConversationOutcomeStats(sessionMatch),
    languagePipeline ? CallSession.aggregate(languagePipeline) : Promise.resolve([]),
  ]);

  const facet = facetResults[0] || {};
  const s = facet.summary?.[0] || {};

  const bucketMap = new Map((facet.outcomeBuckets || []).map((row) => [row._id, row.count || 0]));
  const buckets = OUTCOME_BUCKET_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    count: bucketMap.get(def.key) || 0,
  }));

  const followUpMap = new Map(
    (facet.followUpByStatus || []).map((row) => [row._id, row.count || 0])
  );
  const followUpBreakdown = CallSession.FOLLOW_UP_STATUSES.map((status) => ({
    status,
    count: followUpMap.get(status) || 0,
  }));

  const totalCalls = s.totalCalls || 0;
  const connectedCalls = s.connectedCalls || 0;
  const eligibleTelephonySessions = s.eligibleTelephonySessions || 0;
  const dryRunCalls = s.dryRunCalls || 0;
  const durationSampleCount = s.durationSampleCount || 0;
  const avgDurationSec = computeAvgDuration(s.durationSum || 0, durationSampleCount);
  const connectionRatePct = computePct(connectedCalls, eligibleTelephonySessions);

  return {
    startDate,
    endDate,
    sessionMatch,
    summary: {
      totalCalls,
      totalCallAttempts,
      connectedCalls,
      eligibleTelephonySessions,
      connectionRatePct,
      dryRunCalls,
      simulatedProviderCalls: s.simulatedProviderCalls || 0,
      completedCalls:
        (facet.byTelephonyState || []).find((r) => r._id === 'completed')?.count || 0,
      noAnswerCalls: bucketMap.get('no_answer') || 0,
      busyCalls: bucketMap.get('busy') || 0,
      rejectedCalls: bucketMap.get('rejected') || 0,
      failedCalls: bucketMap.get('failed') || 0,
      cancelledCalls: bucketMap.get('cancelled') || 0,
      interruptedCalls: bucketMap.get('interrupted') || 0,
      otherOrNotApplicableCalls: bucketMap.get('other_not_applicable') || 0,
      avgDurationSec,
      durationSampleCount,
      interestedStudents: conversationStats.interestedStudents,
      pendingFollowUps: s.actionablePendingFollowUps || 0,
      actionablePendingFollowUps: s.actionablePendingFollowUps || 0,
      scheduledFollowUps: followUpMap.get('scheduled') || 0,
      rawPendingFollowUps: followUpMap.get('pending') || 0,
      completedFollowUps: followUpMap.get('completed') || 0,
      handoverCount: s.handoverCount || 0,
      optOutCount: s.optOutCount || 0,
    },
    callsByDay: (facet.callsByDay || []).map((row) => ({
      dateKey: row._id,
      totalCalls: row.totalCalls || 0,
      connectedCalls: row.connectedCalls || 0,
      noAnswerCalls: row.noAnswerCalls || 0,
      failedCalls: row.failedCalls || 0,
      dryRunCalls: row.dryRunCalls || 0,
    })),
    connectionBreakdown: {
      connected: connectedCalls,
      unansweredOrFailed: Math.max(0, eligibleTelephonySessions - connectedCalls),
      dryRunExcluded: Math.max(0, totalCalls - eligibleTelephonySessions),
      eligibleTelephonySessions,
      connectionRatePct,
    },
    outcomeBreakdown: {
      buckets,
      byTelephonyState: (facet.byTelephonyState || []).map((row) => ({
        telephonyState: row._id || 'unknown',
        count: row.count || 0,
      })),
      byOutcome: (facet.byOutcome || []).map((row) => ({
        outcome: row._id || 'unknown',
        count: row.count || 0,
      })),
      bySessionStatus: (facet.bySessionStatus || []).map((row) => ({
        status: row._id || 'unknown',
        count: row.count || 0,
      })),
    },
    handoverOptOutStats: {
      handoverCount: s.handoverCount || 0,
      optOutCount: s.optOutCount || 0,
      ambiguousRefusalCount: s.ambiguousRefusalCount || 0,
      callbackRequestedCount: conversationStats.callbackRequestedCount,
    },
    followUpBreakdown,
    languageBreakdown: (languageAgg || []).map((row) => ({
      language: row._id || 'unknown',
      count: row.count || 0,
      connectedCalls: row.connectedCalls || 0,
    })),
    agentComparison: (facet.byAgent || []).map((row) => ({
      agentId: row._id ? String(row._id) : null,
      agentName: row.agent?.name || 'Unknown Agent',
      status: row.agent?.status || 'unknown',
      primaryLanguage: row.agent?.primaryLanguage || 'unknown',
      totalCalls: row.totalCalls || 0,
      connectedCalls: row.connectedCalls || 0,
      eligibleTelephonySessions: row.eligibleTelephonySessions || 0,
      connectionRatePct: computePct(row.connectedCalls || 0, row.eligibleTelephonySessions || 0),
      dryRunCalls: row.dryRunCalls || 0,
      handoverCount: row.handoverCount || 0,
      optOutCount: row.optOutCount || 0,
      avgDurationSec: computeAvgDuration(row.durationSum || 0, row.durationSampleCount || 0),
      durationSampleCount: row.durationSampleCount || 0,
    })),
  };
}

module.exports = {
  CONNECTED_TELEPHONY_STATES,
  OUTCOME_BUCKET_DEFS,
  getIstTodayStartDate,
  resolveDateBounds,
  buildConnectedMongoQuery,
  buildActionablePendingFollowUpMongoQuery,
  buildSessionMatchFilter,
  computeCallAnalytics,
  getCampaignCallMetricsMap,
};
