const mongoose = require('mongoose');
const { AGENT_LANGUAGES, KNOWLEDGE_TYPES } = require('../../utils/aiAgentConstants');

const pinnedKnowledgeVersionSchema = new mongoose.Schema(
  {
    knowledgeBaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeBase',
      required: true,
    },
    seriesId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeSeries',
      required: true,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    type: {
      type: String,
      enum: KNOWLEDGE_TYPES,
      required: true,
    },
    language: {
      type: String,
      enum: AGENT_LANGUAGES,
      required: true,
    },
    status: {
      type: String,
      enum: ['approved'],
      required: true,
      validate: {
        validator(v) {
          return v === 'approved';
        },
        message: 'Only approved KnowledgeBase versions may be pinned for calling.',
      },
    },
    approvedAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const consentReferenceSnapshotSchema = new mongoose.Schema(
  {
    consentStatus: {
      type: String,
      enum: ['granted'],
      required: true,
      validate: {
        validator(v) {
          return v === 'granted';
        },
        message: 'Consent status must be explicitly granted.',
      },
    },
    consentSource: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 120,
    },
    consentEvidenceRef: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 255,
    },
    consentRecordedAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const eligibilityDecisionSnapshotSchema = new mongoose.Schema(
  {
    decision: {
      type: String,
      enum: ['allowed', 'blocked'],
      required: true,
    },
    checkedAt: {
      type: Date,
      required: true,
    },
    isCampaignEligible: {
      type: Boolean,
      required: true,
    },
    hasVerifiedCallingConsent: {
      type: Boolean,
      required: true,
    },
    preQueueCheckPassed: {
      type: Boolean,
      default: false,
    },
    preDispatchCheckPassed: {
      type: Boolean,
      default: false,
    },
    scheduleTimezone: {
      type: String,
      required: true,
      default: 'Asia/Kolkata',
    },
    campaignStartDateKey: {
      type: String,
      required: true,
    },
    campaignEndDateKey: {
      type: String,
      required: true,
    },
    reasonCodes: {
      type: [String],
      default: [],
    },
    decisionHash: {
      type: String,
      required: true,
      trim: true,
    },
  },
  { _id: false }
);

function enforceImmutableComplianceInvariants(doc, { allowBlocked = false } = {}) {
  if (!doc.consentSnapshot || doc.consentSnapshot.consentStatus !== 'granted') {
    throw new Error('Calling record requires explicit granted consentSnapshot.');
  }
  if (!String(doc.consentSnapshot.consentSource || '').trim() || !String(doc.consentSnapshot.consentEvidenceRef || '').trim()) {
    throw new Error('Calling record requires consentSource and consentEvidenceRef.');
  }
  if (!Array.isArray(doc.linkedKnowledgeVersions) || doc.linkedKnowledgeVersions.length === 0) {
    throw new Error('Calling record requires at least one pinned approved KnowledgeBase version.');
  }
  for (const kbRef of doc.linkedKnowledgeVersions) {
    if (kbRef.status !== 'approved') {
      throw new Error('All pinned KnowledgeBase versions on calling records must be approved.');
    }
  }
  if (!allowBlocked) {
    if (
      !doc.eligibilityDecision ||
      doc.eligibilityDecision.decision !== 'allowed' ||
      doc.eligibilityDecision.isCampaignEligible !== true ||
      doc.eligibilityDecision.hasVerifiedCallingConsent !== true
    ) {
      throw new Error('Calling record cannot be saved without an allowed compliance decision.');
    }
  }
}

module.exports = {
  pinnedKnowledgeVersionSchema,
  consentReferenceSnapshotSchema,
  eligibilityDecisionSnapshotSchema,
  enforceImmutableComplianceInvariants,
};
