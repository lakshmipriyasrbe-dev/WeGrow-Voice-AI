const AuditLog = require('../models/AuditLog');

async function getAuditLogs(req, res, next) {
  try {
    const safeLimit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const safePage = Math.max(Number(req.query.page) || 1, 1);

    const filter = {};
    if (req.query.action) {
      filter.action = String(req.query.action).trim();
    }
    if (req.query.status && ['success', 'failure'].includes(req.query.status)) {
      filter.status = req.query.status;
    }
    if (req.query.actorEmail) {
      filter.actorEmail = String(req.query.actorEmail).toLowerCase().trim();
    }

    const [items, total] = await Promise.all([
      AuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);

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
