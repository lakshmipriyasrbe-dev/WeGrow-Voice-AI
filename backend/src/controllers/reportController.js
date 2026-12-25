const {
  reportsOverviewQuerySchema,
  reportsExportQuerySchema,
} = require('../validators/reportValidator');
const { getReportsOverview, exportReports } = require('../services/reportService');

async function getOverview(req, res, next) {
  try {
    const query = reportsOverviewQuerySchema.parse(req.query);
    const report = await getReportsOverview({ query, actor: req.user, req });
    return res.status(200).json(report);
  } catch (err) {
    return next(err);
  }
}

async function exportReport(req, res, next) {
  try {
    const query = reportsExportQuerySchema.parse(req.query);
    const file = await exportReports({ query, actor: req.user, req });

    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Report-Row-Count', String(file.rowCount));
    return res.status(200).send(file.buffer);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getOverview,
  exportReport,
};
