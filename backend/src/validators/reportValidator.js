const { z } = require('zod');
const mongoose = require('mongoose');
const { assertValidCalendarDateKey } = require('../utils/campaignSchedule');

const ALLOWED_REPORT_RANGES = Object.freeze(['today', '7d', '30d', 'all']);
const ALLOWED_EXPORT_FORMATS = Object.freeze(['csv', 'xlsx']);
const ALLOWED_EXPORT_TYPES = Object.freeze(['calls', 'followups', 'campaigns']);

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const optionalObjectIdSchema = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val), {
    message: 'Invalid ObjectId identifier.',
  })
  .optional();

function parseReportDateInput(val, boundary, ctx) {
  if (val === undefined || val === null || val === '') {
    return undefined;
  }

  const raw = val instanceof Date ? val : String(val).trim();
  if (typeof raw === 'string' && DATE_ONLY_REGEX.test(raw)) {
    try {
      const validKey = assertValidCalendarDateKey(raw, boundary);
      const timeSuffix = boundary === 'dateFrom' ? 'T00:00:00.000+05:30' : 'T23:59:59.999+05:30';
      return new Date(`${validKey}${timeSuffix}`);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err.message,
      });
      return z.NEVER;
    }
  }

  const parsed = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${boundary} must be a valid date (YYYY-MM-DD or ISO-8601 timestamp).`,
    });
    return z.NEVER;
  }
  return parsed;
}

const optionalDateFromSchema = z
  .any()
  .optional()
  .transform((val, ctx) => parseReportDateInput(val, 'dateFrom', ctx));

const optionalDateToSchema = z
  .any()
  .optional()
  .transform((val, ctx) => parseReportDateInput(val, 'dateTo', ctx));

const optionalIncludeSimulatedSchema = z.preprocess((val) => {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  const lowered = String(val).trim().toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  return val;
}, z.boolean().optional());

function applyReportFilterRefinements(schema) {
  return schema.superRefine((data, ctx) => {
    const hasCustomDate = Boolean(data.dateFrom || data.dateTo);
    if (hasCustomDate && data.range !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['range'],
        message: 'Conflicting date filters: specify either range or dateFrom/dateTo, not both.',
      });
    }

    if (data.dateFrom && data.dateTo && data.dateFrom.getTime() > data.dateTo.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dateFrom'],
        message: 'dateFrom must be earlier than or equal to dateTo.',
      });
    }
  });
}

const reportsOverviewQuerySchema = applyReportFilterRefinements(
  z
    .object({
      range: z.enum(ALLOWED_REPORT_RANGES).optional(),
      dateFrom: optionalDateFromSchema,
      dateTo: optionalDateToSchema,
      campaignId: optionalObjectIdSchema,
      agentId: optionalObjectIdSchema,
      includeSimulated: optionalIncludeSimulatedSchema,
    })
    .strict()
).transform((data) => ({
  range: data.dateFrom || data.dateTo ? 'custom' : data.range || '7d',
  dateFrom: data.dateFrom || null,
  dateTo: data.dateTo || null,
  campaignId: data.campaignId || null,
  agentId: data.agentId || null,
  includeSimulated: data.includeSimulated === undefined ? true : data.includeSimulated,
}));

const reportsExportQuerySchema = applyReportFilterRefinements(
  z
    .object({
      format: z.enum(ALLOWED_EXPORT_FORMATS).default('csv'),
      type: z.enum(ALLOWED_EXPORT_TYPES).default('calls'),
      range: z.enum(ALLOWED_REPORT_RANGES).optional(),
      dateFrom: optionalDateFromSchema,
      dateTo: optionalDateToSchema,
      campaignId: optionalObjectIdSchema,
      agentId: optionalObjectIdSchema,
      includeSimulated: optionalIncludeSimulatedSchema,
    })
    .strict()
).transform((data) => ({
  format: data.format,
  type: data.type,
  range: data.dateFrom || data.dateTo ? 'custom' : data.range || '7d',
  dateFrom: data.dateFrom || null,
  dateTo: data.dateTo || null,
  campaignId: data.campaignId || null,
  agentId: data.agentId || null,
  includeSimulated: data.includeSimulated === undefined ? true : data.includeSimulated,
}));

module.exports = {
  ALLOWED_REPORT_RANGES,
  ALLOWED_EXPORT_FORMATS,
  ALLOWED_EXPORT_TYPES,
  reportsOverviewQuerySchema,
  reportsExportQuerySchema,
};
