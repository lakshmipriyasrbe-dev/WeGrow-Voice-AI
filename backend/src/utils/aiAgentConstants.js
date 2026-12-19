const AGENT_LANGUAGES = Object.freeze(['ta', 'en', 'ta-en']);
const AGENT_LANGUAGE_SWITCH_MODES = Object.freeze([
  'auto_detect',
  'strict_selected',
  'tanglish_preferred',
]);
const AGENT_STATUSES = Object.freeze(['draft', 'active', 'inactive', 'archived']);
const TERMINAL_AGENT_STATUSES = Object.freeze(['archived']);

const AGENT_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['active', 'archived']),
  active: Object.freeze(['inactive', 'archived']),
  inactive: Object.freeze(['active', 'archived']),
  archived: Object.freeze([]),
});

const AGENT_SYNC_STATUSES = Object.freeze([
  'synced',
  'reserving_knowledge',
  'updating_entity',
  'staging_snapshot',
  'promoting_references',
  'finalizing',
  'rolling_back',
  'failed_needs_recovery',
]);

const KNOWLEDGE_TYPES = Object.freeze(['course', 'faq', 'policy']);
const KNOWLEDGE_STATUSES = Object.freeze(['draft', 'approved', 'archived']);
const KNOWLEDGE_POLICY_CATEGORIES = Object.freeze([
  'fees_payment',
  'calling_hours',
  'admission_rules',
  'placement_disclaimer',
  'general',
]);
const KNOWLEDGE_ALLOCATION_STATES = Object.freeze([
  'pending_initial',
  'ready',
  'allocating_revision',
  'failed_recoverable',
]);
const KNOWLEDGE_SERIES_SYNC_STATUSES = Object.freeze([
  'synced',
  'pending_operation',
  'finalizing',
  'failed_needs_recovery',
]);
const KNOWLEDGE_BASE_SYNC_STATUSES = Object.freeze([
  'synced',
  'pending_operation',
  'finalizing',
  'failed_needs_recovery',
]);

// Immutable compliance guardrails locked across all AI agents; never configurable via UI/API.
const LOCKED_COMPLIANCE_GUARDRAILS = Object.freeze({
  enforceDoNotCall: true,
  requireConsentVerification: true,
  honorOptOutImmediately: true,
  forbidUnapprovedFeesOrDiscounts: true,
  forbidPlacementGuarantees: true,
});

// Strict Staff read-only allowlists (never expose internal fencing, lease tokens, or draft states).
const STAFF_ALLOWED_AGENT_FIELDS = Object.freeze([
  '_id',
  'name',
  'slug',
  'description',
  'identity',
  'roleTitle',
  'personalityStyle',
  'welcomeGreeting',
  'primaryLanguage',
  'supportedLanguages',
  'languageSwitchingMode',
  'escalationRules',
  'complianceGuardrails',
  'linkedKnowledgeVersions',
  'status',
  'isOperational',
  'activeVersion',
  'activatedAt',
  'updatedAt',
]);

const STAFF_ALLOWED_KNOWLEDGE_FIELDS = Object.freeze([
  '_id',
  'seriesId',
  'version',
  'type',
  'title',
  'summary',
  'content',
  'language',
  'keywords',
  'courseDetails',
  'faqDetails',
  'policyDetails',
  'status',
  'approvedAt',
  'updatedAt',
]);

class ModuleFiveError extends Error {
  constructor(message, { statusCode = 400, code = 'MODULE_FIVE_ERROR', details = null } = {}) {
    super(message);
    this.name = 'ModuleFiveError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

module.exports = {
  AGENT_LANGUAGES,
  AGENT_LANGUAGE_SWITCH_MODES,
  AGENT_STATUSES,
  TERMINAL_AGENT_STATUSES,
  AGENT_TRANSITIONS,
  AGENT_SYNC_STATUSES,
  KNOWLEDGE_TYPES,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_POLICY_CATEGORIES,
  KNOWLEDGE_ALLOCATION_STATES,
  KNOWLEDGE_SERIES_SYNC_STATUSES,
  KNOWLEDGE_BASE_SYNC_STATUSES,
  LOCKED_COMPLIANCE_GUARDRAILS,
  STAFF_ALLOWED_AGENT_FIELDS,
  STAFF_ALLOWED_KNOWLEDGE_FIELDS,
  ModuleFiveError,
};
