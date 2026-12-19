const AuditLog = require('../models/AuditLog');
const AiAgent = require('../models/AiAgent');
const KnowledgeSeries = require('../models/KnowledgeSeries');
const KnowledgeBase = require('../models/KnowledgeBase');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { resolveAuditLogsAuthority } = require('../services/auditService');

async function getAuditLogs(req, res, next) {
  try {
    const safeLimit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const safePage = Math.max(Number(req.query.page) || 1, 1);
    const includeNonAuthoritative = String(req.query.includeNonAuthoritative || '').toLowerCase() === 'true';

    const filter = {};
    if (req.query.action) {
      filter.action = String(req.query.action).trim();
    }
    if (req.query.resourceType) {
      filter.resourceType = String(req.query.resourceType).trim();
    }
    if (req.query.status && ['success', 'failure'].includes(req.query.status)) {
      filter.status = req.query.status;
    }
    if (req.query.actorEmail) {
      filter.actorEmail = String(req.query.actorEmail).toLowerCase().trim();
    }

    const dbQuery = includeNonAuthoritative
      ? filter
      : {
          ...filter,
          $or: [{ isFenced: { $ne: true } }, { auditState: { $ne: 'superseded' } }],
        };

    const [rawItems, total] = await Promise.all([
      AuditLog.find(dbQuery)
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      AuditLog.countDocuments(dbQuery),
    ]);

    const resolved = await resolveAuditLogsAuthority(rawItems, {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      OperationCommitLedgerModel: OperationCommitLedger,
    });

    const items = includeNonAuthoritative
      ? resolved
      : resolved.filter((entry) => entry.isAuthoritativeVisible);

    return res.status(200).json({
      items,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        pages: Math.ceil(total / safeLimit) || 1,
      },
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = { getAuditLogs };
