const { z } = require('zod');
const {
  LEAD_LANGUAGES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  CONSENT_STATUSES,
} = require('../models/Lead');
const { DUPLICATE_POLICIES } = require('../models/UploadedFile');

const optionalTrimmedString = (max = 120) => z.string().trim().max(max).optional();

const listLeadsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: optionalTrimmedString(120),
  status: z.enum(LEAD_STATUSES).optional(),
  course: optionalTrimmedString(120),
  language: z.enum(LEAD_LANGUAGES).optional(),
  source: z.enum(LEAD_SOURCES).optional(),
  doNotCall: z.enum(['true', 'false']).optional(),
  consentStatus: z.enum(CONSENT_STATUSES).optional(),
});

const listUploadsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['previewed', 'confirmed', 'cancelled', 'expired', 'failed']).optional(),
});

const templateQuerySchema = z.object({
  format: z.enum(['xlsx', 'csv']).default('xlsx'),
});

const columnMappingSchema = z
  .object({
    student_name: optionalTrimmedString(120),
    mobile_number: optionalTrimmedString(120),
    course: optionalTrimmedString(120),
    qualification: optionalTrimmedString(120),
    language: optionalTrimmedString(120),
    enquiry_date: optionalTrimmedString(120),
  })
  .optional();

const confirmImportSchema = z.object({
  uploadFileId: z.string().trim().min(1, 'uploadFileId is required.'),
  duplicatePolicy: z.enum(DUPLICATE_POLICIES, {
    errorMap: () => ({ message: 'duplicatePolicy must be either "skip" or "update".' }),
  }),
  idempotencyKey: z.string().trim().min(4).max(128).optional(),
});

const createLeadSchema = z.object({
  studentName: z.string().trim().min(1, 'Student name is required.').max(120),
  mobileNumber: z.union([z.string().trim().min(1), z.number()]),
  course: optionalTrimmedString(120),
  qualification: optionalTrimmedString(120),
  preferredLanguage: z.enum(LEAD_LANGUAGES).default('unknown'),
  enquiryDate: z.string().trim().optional().nullable(),
  consentStatus: z.enum(CONSENT_STATUSES).default('unknown'),
  consentSource: optionalTrimmedString(120),
  consentRecordedAt: z.string().trim().optional().nullable(),
  consentEvidenceRef: optionalTrimmedString(255),
  notes: optionalTrimmedString(1000),
});

const updateLeadSchema = z
  .object({
    studentName: z.string().trim().min(1).max(120).optional(),
    mobileNumber: z.union([z.string().trim().min(1), z.number()]).optional(),
    course: optionalTrimmedString(120),
    qualification: optionalTrimmedString(120),
    preferredLanguage: z.enum(LEAD_LANGUAGES).optional(),
    enquiryDate: z.string().trim().optional().nullable(),
    status: z.enum(LEAD_STATUSES).optional(),
    consentStatus: z.enum(CONSENT_STATUSES).optional(),
    consentSource: optionalTrimmedString(120),
    consentRecordedAt: z.string().trim().optional().nullable(),
    consentEvidenceRef: optionalTrimmedString(255),
    notes: optionalTrimmedString(1000),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update.',
  });

const optOutLeadSchema = z.object({
  reason: optionalTrimmedString(300),
});

module.exports = {
  listLeadsQuerySchema,
  listUploadsQuerySchema,
  templateQuerySchema,
  columnMappingSchema,
  confirmImportSchema,
  createLeadSchema,
  updateLeadSchema,
  optOutLeadSchema,
};
