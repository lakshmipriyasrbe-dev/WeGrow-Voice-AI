const { ROLES } = require('../config/permissions');
const {
  AGENT_STATUSES,
  TERMINAL_AGENT_STATUSES,
  AGENT_TRANSITIONS,
  AGENT_LANGUAGES,
  LOCKED_COMPLIANCE_GUARDRAILS,
  STAFF_ALLOWED_AGENT_FIELDS,
  STAFF_ALLOWED_KNOWLEDGE_FIELDS,
} = require('./aiAgentConstants');

function isValidAgentStatus(status) {
  return AGENT_STATUSES.includes(status);
}

function isTerminalAgentStatus(status) {
  return TERMINAL_AGENT_STATUSES.includes(status);
}

function isEditableAgentStatus(status) {
  return isValidAgentStatus(status) && !isTerminalAgentStatus(status);
}

function canTransitionAgentStatus(fromStatus, toStatus) {
  if (!isValidAgentStatus(fromStatus) || !isValidAgentStatus(toStatus)) {
    return false;
  }
  return (AGENT_TRANSITIONS[fromStatus] || []).includes(toStatus);
}

function validateComplianceGuardrails(guardrails) {
  if (!guardrails || typeof guardrails !== 'object') {
    return { valid: true, normalized: { ...LOCKED_COMPLIANCE_GUARDRAILS } };
  }

  for (const [key, requiredVal] of Object.entries(LOCKED_COMPLIANCE_GUARDRAILS)) {
    if (Object.prototype.hasOwnProperty.call(guardrails, key) && guardrails[key] !== requiredVal) {
      return {
        valid: false,
        code: 'COMPLIANCE_GUARDRAIL_LOCKED',
        message: `Compliance guardrail "${key}" cannot be modified or disabled.`,
      };
    }
  }

  return { valid: true, normalized: { ...LOCKED_COMPLIANCE_GUARDRAILS } };
}

/**
 * Enforces mandatory Agent activation checks:
 * - Archived agents cannot be activated
 * - Unsynced agents cannot be activated
 * - At least one linked approved knowledge version is strictly required (no bypass)
 * - Every linked knowledge version must still be approved and synced
 * - Required profile, greeting, language, instructions, and compliance guardrails must be valid
 */
function validateAgentActivationPreconditions(agent, resolvedKnowledgeDocs = []) {
  if (!agent) {
    return { valid: false, statusCode: 404, code: 'AGENT_NOT_FOUND', message: 'AI Agent not found.' };
  }

  if (agent.status === 'archived') {
    return {
      valid: false,
      statusCode: 409,
      code: 'AGENT_ARCHIVED',
      message: 'Archived AI Agents cannot be activated.',
    };
  }

  if (!canTransitionAgentStatus(agent.status, 'active')) {
    return {
      valid: false,
      statusCode: 409,
      code: 'INVALID_AGENT_TRANSITION',
      message: `Cannot activate AI Agent from status "${agent.status}".`,
    };
  }

  if (agent.syncStatus && agent.syncStatus !== 'synced') {
    return {
      valid: false,
      statusCode: 409,
      code: 'AGENT_REQUIRES_RECOVERY',
      message: 'AI Agent has an incomplete or unsynced operation and must recover before activation.',
    };
  }

  const guardCheck = validateComplianceGuardrails(agent.complianceGuardrails);
  if (!guardCheck.valid) {
    return {
      valid: false,
      statusCode: 400,
      code: guardCheck.code,
      message: guardCheck.message,
    };
  }

  if (!AGENT_LANGUAGES.includes(agent.primaryLanguage)) {
    return {
      valid: false,
      statusCode: 400,
      code: 'INVALID_AGENT_LANGUAGE',
      message: 'Agent primaryLanguage must be Tamil (ta), English (en), or Tanglish (ta-en).',
    };
  }

  if (!agent.name || !agent.identity || !agent.welcomeGreeting || !agent.instructions) {
    return {
      valid: false,
      statusCode: 400,
      code: 'INCOMPLETE_AGENT_PROFILE',
      message: 'Agent profile, greeting, and conversation instructions must be complete before activation.',
    };
  }

  const linkedRefs = Array.isArray(agent.linkedKnowledgeVersions) ? agent.linkedKnowledgeVersions : [];
  if (linkedRefs.length === 0) {
    return {
      valid: false,
      statusCode: 400,
      code: 'KNOWLEDGE_REQUIRED_FOR_ACTIVATION',
      message: 'At least one linked approved KnowledgeBase version is required before activating an AI Agent.',
    };
  }

  const docMap = new Map(resolvedKnowledgeDocs.map((doc) => [String(doc._id), doc]));
  for (const ref of linkedRefs) {
    const doc = docMap.get(String(ref.knowledgeBaseId));
    if (!doc) {
      return {
        valid: false,
        statusCode: 409,
        code: 'LINKED_KNOWLEDGE_MISSING',
        message: `Linked knowledge version "${ref.knowledgeBaseId}" no longer exists.`,
      };
    }
    if (doc.status !== 'approved') {
      return {
        valid: false,
        statusCode: 409,
        code: 'LINKED_KNOWLEDGE_NOT_APPROVED',
        message: `Linked knowledge version "${doc.title}" (v${doc.version}) is "${doc.status}" and must be approved.`,
      };
    }
    if (doc.syncStatus && doc.syncStatus !== 'synced') {
      return {
        valid: false,
        statusCode: 409,
        code: 'LINKED_KNOWLEDGE_UNSYNCED',
        message: `Linked knowledge version "${doc.title}" (v${doc.version}) is not synced.`,
      };
    }
    if (String(doc.seriesId) !== String(ref.seriesId) || Number(doc.version) !== Number(ref.version)) {
      return {
        valid: false,
        statusCode: 409,
        code: 'LINKED_KNOWLEDGE_VERSION_MISMATCH',
        message: `Linked knowledge metadata mismatch for "${doc.title}".`,
      };
    }
  }

  return { valid: true, statusCode: 200, code: null, message: null };
}

/**
 * Operational readiness requires synced active state, zero pending operations,
 * at least one linked approved knowledge version, and locked compliance guardrails.
 */
function computeAgentOperationalReadiness(agent) {
  if (!agent) return false;
  if (agent.status !== 'active') return false;
  if (agent.syncStatus !== 'synced') return false;
  if (agent.pendingOperation) return false;
  if (!Array.isArray(agent.linkedKnowledgeVersions) || agent.linkedKnowledgeVersions.length === 0) {
    return false;
  }
  const guardCheck = validateComplianceGuardrails(agent.complianceGuardrails);
  return guardCheck.valid;
}

function pickAllowedFields(doc, allowlist) {
  if (!doc) return null;
  const plain = typeof doc.toJSON === 'function' ? doc.toJSON() : doc;
  const projected = {};
  for (const field of allowlist) {
    if (Object.prototype.hasOwnProperty.call(plain, field)) {
      projected[field] = plain[field];
    }
  }
  return projected;
}

function projectAgentForRole(agent, role) {
  if (!agent) return null;
  if (role === ROLES.ADMIN) {
    return typeof agent.toJSON === 'function' ? agent.toJSON() : agent;
  }
  // Staff cannot see unsynced, draft, or archived agents as operational configs
  if (!computeAgentOperationalReadiness(agent)) {
    return null;
  }
  return pickAllowedFields(agent, STAFF_ALLOWED_AGENT_FIELDS);
}

function projectKnowledgeForRole(knowledgeDoc, role) {
  if (!knowledgeDoc) return null;
  if (role === ROLES.ADMIN) {
    return typeof knowledgeDoc.toJSON === 'function' ? knowledgeDoc.toJSON() : knowledgeDoc;
  }
  if (knowledgeDoc.status !== 'approved') {
    return null;
  }
  return pickAllowedFields(knowledgeDoc, STAFF_ALLOWED_KNOWLEDGE_FIELDS);
}

module.exports = {
  isValidAgentStatus,
  isTerminalAgentStatus,
  isEditableAgentStatus,
  canTransitionAgentStatus,
  validateComplianceGuardrails,
  validateAgentActivationPreconditions,
  computeAgentOperationalReadiness,
  projectAgentForRole,
  projectKnowledgeForRole,
};
