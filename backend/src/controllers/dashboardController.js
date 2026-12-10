const { dashboardOverviewQuerySchema } = require('../validators/dashboardValidator');
const { getDashboardOverview } = require('../services/dashboardService');

async function getOverview(req, res, next) {
  try {
    const parsed = dashboardOverviewQuerySchema.parse(req.query);
    const data = await getDashboardOverview({ range: parsed.range });
    return res.status(200).json(data);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getOverview,
};
