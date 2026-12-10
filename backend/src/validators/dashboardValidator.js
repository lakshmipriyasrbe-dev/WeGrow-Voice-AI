const { z } = require('zod');

const ALLOWED_RANGES = ['today', '7d', '30d', 'all'];

const dashboardOverviewQuerySchema = z.object({
  range: z.enum(ALLOWED_RANGES).default('7d'),
});

module.exports = {
  ALLOWED_RANGES,
  dashboardOverviewQuerySchema,
};
