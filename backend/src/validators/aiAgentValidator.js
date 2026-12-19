const { z } = require('zod');
const mongoose = require('mongoose');
const {
  AGENT_LANGUAGES,
  AGENT_LANGUAGE_SWITCH_MODES,
  AGENT_STATUSES,
  KNOWLEDGE_TYPES,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_POLICY_CATEGORIES,
  LOCKED_COMPLIANCE_GUARDRAILS,
} = require('../utils/aiAgentConstants');

const objectIdStringSchema = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val), { message: 'Invalid ObjectId identifier.' });

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'idempotencyKey must be at least 8 characters.')
  .max(128, 'idempotencyKey must be at most 128 characters.');

const courseDetailsSchema = z.object({
  courseName: z.string().trim().max(160).default(''),
  duration: z.string().trim().max(120).default(''),
  eligibility: z.string().trim().max(400).default(''),
  feesSummary: z.string().trim().max(400).default(''),
  trainingMode: z.string().trim().max(120).default(''),
  placementGuidance: z.string().trim().max(500).default(''),
  keyHighlights: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
});

const faqDetailsSchema = z.object({
  question: z.string().trim().max(400).default(''),
  answer: z.string().trim().max(2000).default(''),
  topicTags: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
});

const policyDetailsSchema = z.object({
  policyCategory: z.enum([...KNOWLEDGE_POLICY_CATEGORIES, '']).default(''),
  rules: z.array(z.string().trim().min(1).max(400)).max(30).default([]),
});

const complianceGuardrailsInputSchema = z
  .object({
    enforceDoNotCall: z.boolean().optional(),
    requireConsentVerification: z.boolean().optional(),
    honorOptOutImmediately: z.boolean().optional(),
    forbidUnapprovedFeesOrDiscounts: z.boolean().optional(),
    forbidPlacementGuarantees: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    for (const [key, lockedValue] of Object.entries(LOCKED_COMPLIANCE_GUARDRAILS)) {
      if (val[key] !== undefined && val[key] !== lockedValue) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `Compliance guardrail "${key}" cannot be disabled.`,
        });
      }
    }
  });

const createKnowledgeSeriesSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2)
    .max(160)
    .regex(/^[a-z0-9-]+$/, 'slug must contain only lowercase letters, numbers, and hyphens.')
    .optional(),
  type: z.enum(KNOWLEDGE_TYPES),
  language: z.enum(AGENT_LANGUAGES),
  title: z.string().trim().min(2).max(160),
  summary: z.string().trim().max(500).default(''),
  content: z.string().trim().min(10).max(10000),
  keywords: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  courseDetails: courseDetailsSchema.optional(),
  faqDetails: faqDetailsSchema.optional(),
  policyDetails: policyDetailsSchema.optional(),
});

const createKnowledgeRevisionSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  title: z.string().trim().min(2).max(160).optional(),
  summary: z.string().trim().max(500).optional(),
  content: z.string().trim().min(10).max(10000).optional(),
  language: z.enum(AGENT_LANGUAGES).optional(),
  keywords: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  courseDetails: courseDetailsSchema.optional(),
  faqDetails: faqDetailsSchema.optional(),
  policyDetails: policyDetailsSchema.optional(),
});

const updateKnowledgeDraftSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema.optional(),
    title: z.string().trim().min(2).max(160).optional(),
    summary: z.string().trim().max(500).optional(),
    content: z.string().trim().min(10).max(10000).optional(),
    language: z.enum(AGENT_LANGUAGES).optional(),
    keywords: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    courseDetails: courseDetailsSchema.optional(),
    faqDetails: faqDetailsSchema.optional(),
    policyDetails: policyDetailsSchema.optional(),
  })
  .refine((data) => Object.keys(data).some((k) => k !== 'idempotencyKey' && data[k] !== undefined), {
    message: 'At least one draft field must be provided for update.',
  });

const knowledgeLifecycleSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  reason: z.string().trim().max(300).optional(),
});

const listKnowledgeQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  type: z.enum(KNOWLEDGE_TYPES).optional(),
  status: z.enum(KNOWLEDGE_STATUSES).optional(),
  language: z.enum(AGENT_LANGUAGES).optional(),
  seriesId: objectIdStringSchema.optional(),
  search: z.string().trim().max(120).optional(),
});

const instructionsInputSchema = z.object({
  roleAndResponsibilities: z.string().trim().min(10).max(2000),
  objectives: z.array(z.string().trim().min(2).max(300)).min(1).max(15),
  introductionInstructions: z.string().trim().min(10).max(1500),
  enquiryHandlingInstructions: z.string().trim().min(10).max(2500),
  followUpQuestions: z.array(z.string().trim().min(2).max(300)).max(15).default([]),
  closingInstructions: z.string().trim().min(5).max(1500),
  unclearOrUnrelatedInstructions: z.string().trim().min(5).max(1500),
});

const escalationRulesInputSchema = z.object({
  escalateToHumanOnComplaints: z.boolean().default(true),
  escalateOnComplexFeeDispute: z.boolean().default(true),
  escalateOnOptOutRequest: z.boolean().default(true),
  maxConsecutiveClarifications: z.coerce.number().int().min(1).max(5).default(2),
  escalationMessage: z.string().trim().min(5).max(500).optional(),
});

const createAgentSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(2).max(120),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(2)
      .max(140)
      .regex(/^[a-z0-9-]+$/, 'slug must contain only lowercase letters, numbers, and hyphens.')
      .optional(),
    description: z.string().trim().max(1000).default(''),
    identity: z.string().trim().min(2).max(300),
    roleTitle: z.string().trim().min(2).max(120),
    personalityStyle: z.string().trim().min(5).max(500),
    welcomeGreeting: z.string().trim().min(10).max(1000),
    primaryLanguage: z.enum(AGENT_LANGUAGES),
    supportedLanguages: z.array(z.enum(AGENT_LANGUAGES)).min(1).max(3),
    languageSwitchingMode: z.enum(AGENT_LANGUAGE_SWITCH_MODES).default('auto_detect'),
    instructions: instructionsInputSchema,
    escalationRules: escalationRulesInputSchema.default({}),
    complianceGuardrails: complianceGuardrailsInputSchema.optional(),
    linkedKnowledgeVersionIds: z.array(objectIdStringSchema).max(50).default([]),
  })
  .superRefine((data, ctx) => {
    if (!data.supportedLanguages.includes(data.primaryLanguage)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['supportedLanguages'],
        message: 'supportedLanguages must include primaryLanguage.',
      });
    }
  });

const updateAgentSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(1000).optional(),
    identity: z.string().trim().min(2).max(300).optional(),
    roleTitle: z.string().trim().min(2).max(120).optional(),
    personalityStyle: z.string().trim().min(5).max(500).optional(),
    welcomeGreeting: z.string().trim().min(10).max(1000).optional(),
    primaryLanguage: z.enum(AGENT_LANGUAGES).optional(),
    supportedLanguages: z.array(z.enum(AGENT_LANGUAGES)).min(1).max(3).optional(),
    languageSwitchingMode: z.enum(AGENT_LANGUAGE_SWITCH_MODES).optional(),
    instructions: instructionsInputSchema.partial().optional(),
    escalationRules: escalationRulesInputSchema.partial().optional(),
    complianceGuardrails: complianceGuardrailsInputSchema.optional(),
    linkedKnowledgeVersionIds: z.array(objectIdStringSchema).max(50).optional(),
  })
  .refine((data) => Object.keys(data).some((k) => k !== 'idempotencyKey' && data[k] !== undefined), {
    message: 'At least one field must be provided for AI Agent update.',
  });

const agentLifecycleSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  reason: z.string().trim().max(300).optional(),
});

const agentTestPreviewSchema = z.object({
  samplePrompt: z.string().trim().min(2).max(1000),
  preferredLanguage: z.enum(AGENT_LANGUAGES).optional(),
  simulatedLeadState: z
    .object({
      doNotCall: z.boolean().default(false),
      consentStatus: z.enum(['unknown', 'granted', 'opted_out']).default('granted'),
    })
    .default({ doNotCall: false, consentStatus: 'granted' }),
});

const listAgentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(AGENT_STATUSES).optional(),
  language: z.enum(AGENT_LANGUAGES).optional(),
  search: z.string().trim().max(120).optional(),
});

module.exports = {
  createKnowledgeSeriesSchema,
  createKnowledgeRevisionSchema,
  updateKnowledgeDraftSchema,
  knowledgeLifecycleSchema,
  listKnowledgeQuerySchema,
  createAgentSchema,
  updateAgentSchema,
  agentLifecycleSchema,
  agentTestPreviewSchema,
  listAgentsQuerySchema,
};
