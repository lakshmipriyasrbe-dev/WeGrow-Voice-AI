const { z } = require('zod');
const mongoose = require('mongoose');
const {
  LEAD_LANGUAGES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  CONSENT_STATUSES,
} = require('../models/Lead');
const { CAMPAIGN_LANGUAGES, CAMPAIGN_STATUSES } = require('../utils/campaignLifecycle');
const {
  DEFAULT_TIMEZONE,
  ALLOWED_CALLING_DAYS,
  DEFAULT_ALLOWED_DAYS,
  isValidIanaTimezone,
  isValidTimeHHmm,
  parseTimeToMinutes,
  extractCalendarDateKey,
} = require('../utils/campaignSchedule');
const { CAMPAIGN_INDIVIDUAL_MAX_IDS } = require('../utils/campaignEligibility');

const optionalTrimmedString = (max = 120) => z.string().trim().max(max).optional();
const objectIdStringSchema = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val), { message: 'Invalid ObjectId identifier.' });

const callingWindowSchema = z
  .object({
    startTime: z
      .string()
      .trim()
      .refine((val) => isValidTimeHHmm(val), {
        message: 'startTime must be in 24-hour HH:mm format.',
      })
      .default('09:30'),
    endTime: z
      .string()
      .trim()
      .refine((val) => isValidTimeHHmm(val), {
        message: 'endTime must be in 24-hour HH:mm format.',
      })
      .default('19:30'),
    timezone: z
      .string()
      .trim()
      .refine((val) => isValidIanaTimezone(val), {
        message: 'timezone must be a valid IANA timezone (e.g., Asia/Kolkata).',
      })
      .default(DEFAULT_TIMEZONE),
    allowedDays: z
      .array(z.enum(ALLOWED_CALLING_DAYS))
      .min(1, 'At least one calling day must be selected.')
      .max(7)
      .default([...DEFAULT_ALLOWED_DAYS]),
  })
  .superRefine((win, ctx) => {
    const startMins = parseTimeToMinutes(win.startTime);
    const endMins = parseTimeToMinutes(win.endTime);
    if (startMins !== null && endMins !== null && endMins <= startMins) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endTime'],
        message: 'callingWindow.endTime must be later than callingWindow.startTime.',
      });
    }
  });

function validateDatesInRefinement(data, ctx, { requireDates = true } = {}) {
  const timezone = data.callingWindow?.timezone || DEFAULT_TIMEZONE;
  let startKey = null;
  let endKey = null;

  if (data.startDate !== undefined || requireDates) {
    try {
      startKey = extractCalendarDateKey(data.startDate, timezone, 'startDate');
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['startDate'],
        message: err.message,
      });
    }
  }

  if (data.endDate !== undefined || requireDates) {
    try {
      endKey = extractCalendarDateKey(data.endDate, timezone, 'endDate');
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: err.message,
      });
    }
  }

  if (startKey && endKey && endKey < startKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endDate'],
      message: 'endDate must be on or after startDate.',
    });
  }
}

const listCampaignsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: optionalTrimmedString(120),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  language: z.enum(CAMPAIGN_LANGUAGES).optional(),
});

const createCampaignSchema = z
  .object({
    name: z.string().trim().min(2, 'Campaign name must be at least 2 characters.').max(120),
    description: optionalTrimmedString(1000).default(''),
    objective: z
      .string()
      .trim()
      .min(2, 'Campaign objective must be at least 2 characters.')
      .max(300),
    language: z.enum(CAMPAIGN_LANGUAGES, {
      errorMap: () => ({ message: 'Language must be Tamil (ta), English (en), or Tanglish (ta-en).' }),
    }),
    startDate: z.union([z.string().trim().min(1), z.date()]),
    endDate: z.union([z.string().trim().min(1), z.date()]),
    callingWindow: callingWindowSchema.default({
      startTime: '09:30',
      endTime: '19:30',
      timezone: DEFAULT_TIMEZONE,
      allowedDays: [...DEFAULT_ALLOWED_DAYS],
    }),
    assignedStaff: z.array(objectIdStringSchema).max(100).default([]),
  })
  .superRefine((data, ctx) => {
    validateDatesInRefinement(data, ctx, { requireDates: true });
  });

const updateCampaignSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    description: optionalTrimmedString(1000),
    objective: z.string().trim().min(2).max(300).optional(),
    language: z.enum(CAMPAIGN_LANGUAGES).optional(),
    startDate: z.union([z.string().trim().min(1), z.date()]).optional(),
    endDate: z.union([z.string().trim().min(1), z.date()]).optional(),
    callingWindow: callingWindowSchema.optional(),
    assignedStaff: z.array(objectIdStringSchema).max(100).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (Object.keys(data).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one field must be provided for update.',
      });
    }
    validateDatesInRefinement(data, ctx, { requireDates: false });
  });

const activateCampaignSchema = z.object({
  confirmEmpty: z.boolean().default(false),
});

const cancelCampaignSchema = z.object({
  reason: optionalTrimmedString(300).default(''),
});

const listCampaignLeadsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: optionalTrimmedString(120),
  eligibility: z.enum(['all', 'eligible', 'excluded']).default('all'),
  leadStatus: z.enum(LEAD_STATUSES).optional(),
  consentStatus: z.enum(CONSENT_STATUSES).optional(),
});

const leadSelectionFiltersSchema = z.object({
  search: optionalTrimmedString(120),
  status: z.enum(LEAD_STATUSES).optional(),
  course: optionalTrimmedString(120),
  language: z.enum(LEAD_LANGUAGES).optional(),
  source: z.enum(LEAD_SOURCES).optional(),
  doNotCall: z.enum(['true', 'false']).optional(),
  consentStatus: z.enum(CONSENT_STATUSES).optional(),
});

const campaignLeadSelectionSchema = z
  .object({
    mode: z.enum(['individual', 'filter']),
    leadIds: z.array(objectIdStringSchema).max(CAMPAIGN_INDIVIDUAL_MAX_IDS).optional(),
    filters: leadSelectionFiltersSchema.optional(),
    includeExcluded: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.mode === 'individual' && (!Array.isArray(data.leadIds) || data.leadIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['leadIds'],
        message: 'At least one leadId is required for individual selection.',
      });
    }
  });

module.exports = {
  listCampaignsQuerySchema,
  createCampaignSchema,
  updateCampaignSchema,
  activateCampaignSchema,
  cancelCampaignSchema,
  listCampaignLeadsQuerySchema,
  leadSelectionFiltersSchema,
  campaignLeadSelectionSchema,
};
