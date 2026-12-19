const mongoose = require('mongoose');
const AiAgent = require('../models/AiAgent');
const AiAgentVersion = require('../models/AiAgentVersion');
const KnowledgeBase = require('../models/KnowledgeBase');
const OperationIdempotency = require('../models/OperationIdempotency');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { ROLES } = require('../config/permissions');
const {
  LOCKED_COMPLIANCE_GUARDRAILS,
  ModuleFiveError,
} = require('../utils/aiAgentConstants');
const {
  canTransitionAgentStatus,
  validateComplianceGuardrails,
  validateAgentActivationPreconditions,
  computeAgentOperationalReadiness,
  projectAgentForRole,
} = require('../utils/aiAgentLifecycle');
const {
  DEFAULT_OPERATION_LEASE_MS,
  computePayloadHash,
  computeAgentSnapshotHash,
  computeLeaseExpiry,
  createOperationId,
  createOwnerToken,
  acquireEntityOperationOwnership,
  advanceEntityCheckpoint,
  takeoverExpiredOperation,
  finalizeCanonicalCompletion,
} = require('../utils/operationFencing');
const {
  sortKnowledgeIdsDeterministically,
  reserveKnowledgeVersions,
  releaseKnowledgeReservations,
  promoteKnowledgeReservation,
  reconcileKnowledgeRefsDuringRecovery,
  rollbackKnowledgeRefsAndReservations,
} = require('../utils/knowledgeCoordination');
const {
  acquireGlobalOperationIdempotency,
  completeIdempotencyRecord,
  failIdempotencyRecord,
} = require('../utils/idempotencyHelper');
const {
  buildAgentConfigSnapshot,
  stageAgentVersionSnapshot,
  commitAgentVersionSnapshot,
} = require('../utils/snapshotHelper');
const {
  recordAuditLog,
  stageFencedAuditLog,
  finalizeFencedAuditState,
  reconcileCanonicalCommitLedger,
  reconcileSecondaryVersionAuditRefs,
} = require('../services/auditService');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugifyName(name) {
  const base = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return base || `agent-${Date.now()}`;
}

async function resolveApprovedKnowledgeRefs(knowledgeBaseIds = []) {
  const uniqueIds = sortKnowledgeIdsDeterministically(knowledgeBaseIds);
  if (uniqueIds.length === 0) return { refs: [], docs: [] };

  const docs = await KnowledgeBase.find({ _id: { $in: uniqueIds } }).lean();
  const docMap = new Map(docs.map((d) => [String(d._id), d]));

  const refs = [];
  for (const id of uniqueIds) {
    const doc = docMap.get(id);
    if (!doc) {
      throw new ModuleFiveError(`Referenced KnowledgeBase version "${id}" does not exist.`, {
        statusCode: 400,
        code: 'KNOWLEDGE_VERSION_NOT_FOUND',
      });
    }
    if (doc.status !== 'approved') {
      throw new ModuleFiveError(
        `Knowledge version "${doc.title}" (v${doc.version}) must be approved before linking to an AI Agent.`,
        { statusCode: 409, code: 'KNOWLEDGE_NOT_APPROVED' }
      );
    }
    if (doc.syncStatus !== 'synced') {
      throw new ModuleFiveError(
        `Knowledge version "${doc.title}" (v${doc.version}) is not synced.`,
        { statusCode: 409, code: 'KNOWLEDGE_UNSYNCED' }
      );
    }
    refs.push({
      knowledgeBaseId: doc._id,
      seriesId: doc.seriesId,
      version: doc.version,
      type: doc.type,
      title: doc.title,
      language: doc.language,
    });
  }

  return { refs, docs };
}

async function listAgents({ query, actor }) {
  const isAdmin = actor.role === ROLES.ADMIN;
  const page = query.page || 1;
  const limit = query.limit || 20;

  if (!isAdmin && query.status && query.status !== 'active') {
    throw new ModuleFiveError('Forbidden: Staff can access operational active AI Agents only.', {
      statusCode: 403,
      code: 'FORBIDDEN_AGENT_ACCESS',
    });
  }

  const filter = {};
  if (query.language) {
    filter.$and = [
      ...(filter.$and || []),
      { $or: [{ primaryLanguage: query.language }, { supportedLanguages: query.language }] },
    ];
  }
  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$and = [
      ...(filter.$and || []),
      { $or: [{ name: regex }, { identity: regex }, { roleTitle: regex }, { slug: regex }] },
    ];
  }

  if (isAdmin) {
    if (query.status) filter.status = query.status;
  } else {
    filter.status = 'active';
    filter.syncStatus = 'synced';
    filter.isOperational = true;
    filter.pendingOperation = null;
  }

  const [rawItems, total] = await Promise.all([
    AiAgent.find(filter)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AiAgent.countDocuments(filter),
  ]);

  const items = isAdmin
    ? rawItems.map((agent) => ({
        ...agent,
        requiresRecovery:
          agent.syncStatus !== 'synced' || Boolean(agent.pendingLedgerOutbox),
      }))
    : rawItems.map((agent) => projectAgentForRole(agent, actor.role)).filter(Boolean);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

async function getAgentById({ agentId, actor }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const isAdmin = actor.role === ROLES.ADMIN;
  const agent = await AiAgent.findById(agentId).lean();
  if (!agent) {
    throw new ModuleFiveError('AI Agent not found.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  if (!isAdmin) {
    if (!computeAgentOperationalReadiness(agent)) {
      throw new ModuleFiveError(
        'Forbidden: Staff can access synced operational active AI Agents only.',
        { statusCode: 403, code: 'FORBIDDEN_AGENT_ACCESS' }
      );
    }
    return { agent: projectAgentForRole(agent, actor.role) };
  }

  return {
    agent: {
      ...agent,
      requiresRecovery: agent.syncStatus !== 'synced' || Boolean(agent.pendingLedgerOutbox),
    },
  };
}

async function createAgent({ data, actor, req }) {
  const { idempotencyKey, linkedKnowledgeVersionIds = [], complianceGuardrails, ...payload } = data;
  const guardCheck = validateComplianceGuardrails(complianceGuardrails);
  if (!guardCheck.valid) {
    throw new ModuleFiveError(guardCheck.message, { statusCode: 400, code: guardCheck.code });
  }

  const payloadHash = computePayloadHash({
    ...payload,
    linkedKnowledgeVersionIds: sortKnowledgeIdsDeterministically(linkedKnowledgeVersionIds),
    complianceGuardrails: LOCKED_COMPLIANCE_GUARDRAILS,
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'ai_agent:create',
    payloadHash,
    operationId: createOperationId('agcr'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'ai_agent',
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 201,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken } = idem.record;
  const now = new Date();
  const leaseExpiresAt = computeLeaseExpiry(now, DEFAULT_OPERATION_LEASE_MS);

  try {
    const { refs } = await resolveApprovedKnowledgeRefs(linkedKnowledgeVersionIds);
    const slug = payload.slug || `${slugifyName(payload.name)}-${Date.now().toString(36)}`;

    const agentDoc = new AiAgent({
      ...payload,
      slug,
      complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
      linkedKnowledgeVersions: refs,
      status: 'draft',
      isOperational: false,
      activeVersion: 1,
      operationFence: fenceToken,
      syncStatus: 'staging_snapshot',
      createdBy: actor._id,
      updatedBy: actor._id,
    });

    const snapshotConfig = buildAgentConfigSnapshot(agentDoc, { version: 1, status: 'draft' });
    const snapshotHash = computeAgentSnapshotHash(snapshotConfig);

    agentDoc.pendingOperation = {
      operationId,
      action: 'AGENT_CREATED',
      fenceToken,
      ownerToken,
      leaseExpiresAt,
      startedAt: now,
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      checkpoint: 'staging_snapshot',
      targetStatus: 'draft',
      targetVersion: 1,
      targetKnowledgeVersionIds: sortKnowledgeIdsDeterministically(
        refs.map((r) => r.knowledgeBaseId)
      ),
    };

    await agentDoc.save();

    await stageFencedAuditLog({
      req,
      actor,
      action: 'AGENT_CREATED',
      resourceType: 'ai_agent',
      resourceId: agentDoc._id,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentDoc._id,
      operationId,
      fenceToken: agentDoc.operationFence,
      payloadHash,
      details: { name: agentDoc.name, primaryLanguage: agentDoc.primaryLanguage, version: 1 },
    });

    await stageAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentDoc,
      version: 1,
      targetStatus: 'draft',
      operationId,
      fenceToken: agentDoc.operationFence,
      ownerToken,
      createdBy: actor._id,
      now,
    });

    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentDoc._id,
      fenceToken: agentDoc.operationFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'staging_snapshot',
      toCheckpoint: 'finalizing',
      now,
    });

    const finalized = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agentDoc._id,
      fenceToken: agentDoc.operationFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      action: 'AGENT_CREATED',
      canonicalOwnerType: 'ai_agent',
      setFields: { status: 'draft', isOperational: false, activeVersion: 1 },
      now,
    });

    await commitAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId: agentDoc._id,
      version: 1,
      operationId,
      fenceToken: finalized.operationFence,
      ownerToken,
      snapshotHash,
      allowPostCanonicalCommit: true,
      historicalAuditRef: {
        operationId,
        action: 'AGENT_CREATED',
        fenceToken: finalized.operationFence,
        payloadHash,
        recordedAt: now,
      },
      now,
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentDoc._id,
      operationId,
      action: 'AGENT_CREATED',
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { agent: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      responseStatusCode: 201,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 201, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      errorCode: err.code || 'AGENT_CREATE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function updateAgent({ agentId, data, actor, req }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, linkedKnowledgeVersionIds, complianceGuardrails, ...patchFields } = data;
  const guardCheck = validateComplianceGuardrails(complianceGuardrails);
  if (!guardCheck.valid) {
    throw new ModuleFiveError(guardCheck.message, { statusCode: 400, code: guardCheck.code });
  }

  const payloadHash = computePayloadHash({
    agentId: String(agentId),
    ...patchFields,
    ...(linkedKnowledgeVersionIds !== undefined
      ? { linkedKnowledgeVersionIds: sortKnowledgeIdsDeterministically(linkedKnowledgeVersionIds) }
      : {}),
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'ai_agent:update',
    payloadHash,
    operationId: createOperationId('agupd'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'ai_agent',
    targetResourceId: agentId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken: idemFence } = idem.record;
  const now = new Date();
  let ownedFence = null;
  let reservedNewKbIds = [];

  try {
    const current = await AiAgent.findById(agentId).lean();
    if (!current) {
      throw new ModuleFiveError('AI Agent not found.', {
        statusCode: 404,
        code: 'AGENT_NOT_FOUND',
      });
    }
    if (current.status === 'archived') {
      throw new ModuleFiveError('Archived AI Agents cannot be modified.', {
        statusCode: 409,
        code: 'AGENT_ARCHIVED',
      });
    }

    let nextLinkedRefs = current.linkedKnowledgeVersions || [];
    if (linkedKnowledgeVersionIds !== undefined) {
      if (current.status === 'active' && linkedKnowledgeVersionIds.length === 0) {
        throw new ModuleFiveError(
          'Active AI Agents must retain at least one linked approved KnowledgeBase version.',
          { statusCode: 400, code: 'KNOWLEDGE_REQUIRED_FOR_ACTIVATION' }
        );
      }
      const resolved = await resolveApprovedKnowledgeRefs(linkedKnowledgeVersionIds);
      nextLinkedRefs = resolved.refs;
    }

    const nextPrimaryLang = patchFields.primaryLanguage || current.primaryLanguage;
    const nextSupportedLangs = patchFields.supportedLanguages || current.supportedLanguages;
    if (!nextSupportedLangs.includes(nextPrimaryLang)) {
      throw new ModuleFiveError('supportedLanguages must include primaryLanguage.', {
        statusCode: 400,
        code: 'INVALID_AGENT_LANGUAGE',
      });
    }

    const nextInstructions = patchFields.instructions
      ? { ...current.instructions, ...patchFields.instructions }
      : current.instructions;
    const nextEscalationRules = patchFields.escalationRules
      ? { ...current.escalationRules, ...patchFields.escalationRules }
      : current.escalationRules;

    const nextVersion = (current.activeVersion || 0) + 1;
    const prevKbIds = sortKnowledgeIdsDeterministically(
      (current.linkedKnowledgeVersions || []).map((r) => r.knowledgeBaseId)
    );
    const targetKbIds = sortKnowledgeIdsDeterministically(
      nextLinkedRefs.map((r) => r.knowledgeBaseId)
    );

    const candidateDoc = {
      ...current,
      ...patchFields,
      primaryLanguage: nextPrimaryLang,
      supportedLanguages: nextSupportedLangs,
      instructions: nextInstructions,
      escalationRules: nextEscalationRules,
      complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
      linkedKnowledgeVersions: nextLinkedRefs,
    };

    const snapshotConfig = buildAgentConfigSnapshot(candidateDoc, {
      version: nextVersion,
      status: current.status,
    });
    const snapshotHash = computeAgentSnapshotHash(snapshotConfig);

    const isActiveUpdate = current.status === 'active';
    const initialCheckpoint = isActiveUpdate ? 'reserving_knowledge' : 'updating_entity';

    const owned = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agentId,
      expectedStatuses: ['draft', 'active', 'inactive'],
      action: 'AGENT_UPDATED',
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      initialCheckpoint,
      targetStatus: current.status,
      targetVersion: nextVersion,
      targetKnowledgeVersionIds: targetKbIds,
      previousKnowledgeVersionIds: prevKbIds,
      previousSnapshotState: {
        status: current.status,
        activeVersion: current.activeVersion,
        isOperational: current.isOperational,
      },
      now,
    });
    ownedFence = owned.operationFence;

    await stageFencedAuditLog({
      req,
      actor,
      action: 'AGENT_UPDATED',
      resourceType: 'ai_agent',
      resourceId: agentId,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      fenceToken: ownedFence,
      payloadHash,
      details: {
        version: nextVersion,
        updatedFields: Object.keys(patchFields),
        knowledgeUpdated: linkedKnowledgeVersionIds !== undefined,
      },
    });

    if (isActiveUpdate) {
      // Reserve all target approved KB versions before applying configuration update
      reservedNewKbIds = await reserveKnowledgeVersions({
        KnowledgeBaseModel: KnowledgeBase,
        knowledgeBaseIds: targetKbIds,
        agentId,
        operationId,
        fenceToken: ownedFence,
        leaseExpiresAt: owned.pendingOperation.leaseExpiresAt,
        now,
      });

      await advanceEntityCheckpoint({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: ownedFence,
        operationId,
        ownerToken,
        fromCheckpoint: 'reserving_knowledge',
        toCheckpoint: 'updating_entity',
        now,
      });
    }

    const updatedAgentDoc = await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'updating_entity',
      toCheckpoint: 'staging_snapshot',
      setFields: {
        ...patchFields,
        primaryLanguage: nextPrimaryLang,
        supportedLanguages: nextSupportedLangs,
        instructions: nextInstructions,
        escalationRules: nextEscalationRules,
        linkedKnowledgeVersions: nextLinkedRefs,
        updatedBy: actor._id,
      },
      now,
    });

    await stageAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentDoc: updatedAgentDoc,
      version: nextVersion,
      targetStatus: current.status,
      operationId,
      fenceToken: ownedFence,
      ownerToken,
      createdBy: actor._id,
      now,
    });

    if (isActiveUpdate) {
      await advanceEntityCheckpoint({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: ownedFence,
        operationId,
        ownerToken,
        fromCheckpoint: 'staging_snapshot',
        toCheckpoint: 'promoting_references',
        now,
      });

      const recon = await reconcileKnowledgeRefsDuringRecovery({
        KnowledgeBaseModel: KnowledgeBase,
        agentId,
        agentVersion: nextVersion,
        targetKnowledgeVersionIds: targetKbIds,
        previousKnowledgeVersionIds: prevKbIds,
        operationId,
        recoveryFenceToken: ownedFence,
        now,
      });

      if (!recon.ok) {
        throw new ModuleFiveError(recon.message, {
          statusCode: 409,
          code: recon.code,
        });
      }

      await advanceEntityCheckpoint({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: ownedFence,
        operationId,
        ownerToken,
        fromCheckpoint: 'promoting_references',
        toCheckpoint: 'finalizing',
        now,
      });
    } else {
      await advanceEntityCheckpoint({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: ownedFence,
        operationId,
        ownerToken,
        fromCheckpoint: 'staging_snapshot',
        toCheckpoint: 'finalizing',
        now,
      });
    }

    const finalized = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      action: 'AGENT_UPDATED',
      canonicalOwnerType: 'ai_agent',
      setFields: {
        status: current.status,
        isOperational: current.status === 'active',
        activeVersion: nextVersion,
        updatedBy: actor._id,
      },
      now,
    });

    await commitAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId,
      version: nextVersion,
      operationId,
      fenceToken: finalized.operationFence,
      ownerToken,
      snapshotHash,
      allowPostCanonicalCommit: true,
      historicalAuditRef: {
        operationId,
        action: 'AGENT_UPDATED',
        fenceToken: finalized.operationFence,
        payloadHash,
        recordedAt: now,
      },
      now,
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      action: 'AGENT_UPDATED',
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { agent: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    if (reservedNewKbIds.length > 0 && ownedFence) {
      await releaseKnowledgeReservations({
        KnowledgeBaseModel: KnowledgeBase,
        knowledgeBaseIds: reservedNewKbIds,
        agentId,
        operationId,
        fenceToken: ownedFence,
      });
    }
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      errorCode: err.code || 'AGENT_UPDATE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function activateAgent({ agentId, data, actor, req }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, reason } = data;
  const payloadHash = computePayloadHash({
    agentId: String(agentId),
    action: 'activate',
    reason: reason || '',
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'ai_agent:activate',
    payloadHash,
    operationId: createOperationId('agact'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'ai_agent',
    targetResourceId: agentId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken: idemFence } = idem.record;
  const now = new Date();
  let ownedFence = null;
  let acquiredKbIds = [];

  try {
    const current = await AiAgent.findById(agentId).lean();
    if (!current) {
      throw new ModuleFiveError('AI Agent not found.', {
        statusCode: 404,
        code: 'AGENT_NOT_FOUND',
      });
    }

    const linkedIds = sortKnowledgeIdsDeterministically(
      (current.linkedKnowledgeVersions || []).map((r) => r.knowledgeBaseId)
    );
    const resolvedKBs =
      linkedIds.length > 0 ? await KnowledgeBase.find({ _id: { $in: linkedIds } }).lean() : [];

    const check = validateAgentActivationPreconditions(current, resolvedKBs);
    if (!check.valid) {
      throw new ModuleFiveError(check.message, {
        statusCode: check.statusCode,
        code: check.code,
      });
    }

    const nextVersion = (current.activeVersion || 0) + 1;
    const snapshotConfig = buildAgentConfigSnapshot(current, {
      version: nextVersion,
      status: 'active',
    });
    const snapshotHash = computeAgentSnapshotHash(snapshotConfig);

    const owned = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agentId,
      expectedStatuses: ['draft', 'inactive'],
      action: 'AGENT_ACTIVATED',
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      initialCheckpoint: 'reserving_knowledge',
      targetStatus: 'active',
      targetVersion: nextVersion,
      targetKnowledgeVersionIds: linkedIds,
      previousSnapshotState: {
        status: current.status,
        activeVersion: current.activeVersion,
        isOperational: false,
      },
      now,
    });
    ownedFence = owned.operationFence;

    await stageFencedAuditLog({
      req,
      actor,
      action: 'AGENT_ACTIVATED',
      resourceType: 'ai_agent',
      resourceId: agentId,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      fenceToken: ownedFence,
      payloadHash,
      details: { version: nextVersion, linkedKnowledgeCount: linkedIds.length },
    });

    acquiredKbIds = await reserveKnowledgeVersions({
      KnowledgeBaseModel: KnowledgeBase,
      knowledgeBaseIds: linkedIds,
      agentId,
      operationId,
      fenceToken: ownedFence,
      leaseExpiresAt: owned.pendingOperation.leaseExpiresAt,
      now,
    });

    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'reserving_knowledge',
      toCheckpoint: 'staging_snapshot',
      now,
    });

    await stageAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentDoc: owned,
      version: nextVersion,
      targetStatus: 'active',
      operationId,
      fenceToken: ownedFence,
      ownerToken,
      createdBy: actor._id,
      now,
    });

    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'staging_snapshot',
      toCheckpoint: 'promoting_references',
      now,
    });

    for (const kbId of acquiredKbIds) {
      await promoteKnowledgeReservation({
        KnowledgeBaseModel: KnowledgeBase,
        knowledgeBaseId: kbId,
        agentId,
        agentVersion: nextVersion,
        operationId,
        fenceToken: ownedFence,
        now,
      });
    }

    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'promoting_references',
      toCheckpoint: 'finalizing',
      now,
    });

    const finalized = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: ownedFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      action: 'AGENT_ACTIVATED',
      canonicalOwnerType: 'ai_agent',
      setFields: {
        status: 'active',
        isOperational: true,
        activeVersion: nextVersion,
        activatedAt: now,
        updatedBy: actor._id,
      },
      now,
    });

    await commitAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId,
      version: nextVersion,
      operationId,
      fenceToken: finalized.operationFence,
      ownerToken,
      snapshotHash,
      allowPostCanonicalCommit: true,
      historicalAuditRef: {
        operationId,
        action: 'AGENT_ACTIVATED',
        fenceToken: finalized.operationFence,
        payloadHash,
        recordedAt: now,
      },
      now,
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      action: 'AGENT_ACTIVATED',
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { agent: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    if (ownedFence && acquiredKbIds.length > 0) {
      await releaseKnowledgeReservations({
        KnowledgeBaseModel: KnowledgeBase,
        knowledgeBaseIds: acquiredKbIds,
        agentId,
        operationId,
        fenceToken: ownedFence,
      });
    }
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      errorCode: err.code || 'AGENT_ACTIVATION_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function transitionNonActiveLifecycle({ agentId, targetStatus, actionName, data, actor, req }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, reason } = data;
  const payloadHash = computePayloadHash({
    agentId: String(agentId),
    action: actionName,
    reason: reason || '',
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: `ai_agent:${targetStatus}`,
    payloadHash,
    operationId: createOperationId('aglife'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'ai_agent',
    targetResourceId: agentId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken: idemFence } = idem.record;
  const now = new Date();

  try {
    const current = await AiAgent.findById(agentId).lean();
    if (!current) {
      throw new ModuleFiveError('AI Agent not found.', {
        statusCode: 404,
        code: 'AGENT_NOT_FOUND',
      });
    }
    if (!canTransitionAgentStatus(current.status, targetStatus)) {
      throw new ModuleFiveError(
        `Cannot transition AI Agent from "${current.status}" to "${targetStatus}".`,
        { statusCode: 409, code: 'INVALID_AGENT_TRANSITION' }
      );
    }

    const expectedStatuses = targetStatus === 'inactive' ? ['active'] : ['draft', 'active', 'inactive'];
    const nextVersion = (current.activeVersion || 0) + 1;
    const snapshotConfig = buildAgentConfigSnapshot(current, {
      version: nextVersion,
      status: targetStatus,
    });
    const snapshotHash = computeAgentSnapshotHash(snapshotConfig);
    const linkedIds = sortKnowledgeIdsDeterministically(
      (current.linkedKnowledgeVersions || []).map((r) => r.knowledgeBaseId)
    );

    const owned = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agentId,
      expectedStatuses,
      action: actionName,
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      initialCheckpoint: 'staging_snapshot',
      targetStatus,
      targetVersion: nextVersion,
      targetKnowledgeVersionIds: [],
      previousKnowledgeVersionIds: linkedIds,
      now,
    });

    await stageFencedAuditLog({
      req,
      actor,
      action: actionName,
      resourceType: 'ai_agent',
      resourceId: agentId,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      fenceToken: owned.operationFence,
      payloadHash,
      details: { fromStatus: current.status, toStatus: targetStatus, version: nextVersion },
    });

    await stageAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentDoc: owned,
      version: nextVersion,
      targetStatus,
      operationId,
      fenceToken: owned.operationFence,
      ownerToken,
      createdBy: actor._id,
      now,
    });

    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: owned.operationFence,
      operationId,
      ownerToken,
      fromCheckpoint: 'staging_snapshot',
      toCheckpoint: 'finalizing',
      now,
    });

    // Release active KnowledgeBase references owned by this Agent
    if (linkedIds.length > 0) {
      await KnowledgeBase.updateMany(
        { _id: { $in: linkedIds } },
        {
          $pull: {
            pendingReservations: { agentId: String(agentId) },
            activeAgentRefs: { agentId: String(agentId) },
          },
        }
      );
    }

    const timestampField = targetStatus === 'inactive' ? { deactivatedAt: now } : { archivedAt: now };
    const finalized = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agentId,
      fenceToken: owned.operationFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      expectedSnapshotHash: snapshotHash,
      action: actionName,
      canonicalOwnerType: 'ai_agent',
      setFields: {
        status: targetStatus,
        isOperational: false,
        activeVersion: nextVersion,
        updatedBy: actor._id,
        ...timestampField,
      },
      now,
    });

    await commitAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId,
      version: nextVersion,
      operationId,
      fenceToken: finalized.operationFence,
      ownerToken,
      snapshotHash,
      allowPostCanonicalCommit: true,
      historicalAuditRef: {
        operationId,
        action: actionName,
        fenceToken: finalized.operationFence,
        payloadHash,
        recordedAt: now,
      },
      now,
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agentId,
      operationId,
      action: actionName,
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { agent: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      errorCode: err.code || 'AGENT_LIFECYCLE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function deactivateAgent(args) {
  return transitionNonActiveLifecycle({
    ...args,
    targetStatus: 'inactive',
    actionName: 'AGENT_DEACTIVATED',
  });
}

async function archiveAgent(args) {
  return transitionNonActiveLifecycle({
    ...args,
    targetStatus: 'archived',
    actionName: 'AGENT_ARCHIVED',
  });
}

async function getAgentVersions({ agentId, query }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const agent = await AiAgent.findById(agentId).select('_id name status activeVersion').lean();
  if (!agent) {
    throw new ModuleFiveError('AI Agent not found.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  const page = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  const filter = { agentId, commitState: 'committed' };

  const [items, total] = await Promise.all([
    AiAgentVersion.find(filter)
      .sort({ version: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AiAgentVersion.countDocuments(filter),
  ]);

  return {
    agent,
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

async function recoverAgent({ agentId, actor, req }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const outboxResult = await reconcileCanonicalCommitLedger({
    canonicalOwnerModel: AiAgent,
    canonicalOwnerType: 'ai_agent',
    canonicalOwnerId: agentId,
    OperationCommitLedgerModel: OperationCommitLedger,
  });

  const current = await AiAgent.findById(agentId).lean();
  if (!current) {
    throw new ModuleFiveError('AI Agent not found.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  let operationRecovery = { status: 'nothing_pending' };
  const now = new Date();

  if (current.pendingOperation && current.syncStatus !== 'synced') {
    const recoveryOwnerToken = createOwnerToken();
    const recAgent = await takeoverExpiredOperation({
      Model: AiAgent,
      entityId: agentId,
      newOwnerToken: recoveryOwnerToken,
      recoveryCheckpoint: 'promoting_references',
      now,
    });

    const pending = recAgent.pendingOperation;
    const recFence = recAgent.operationFence;

    if (
      Array.isArray(pending.targetKnowledgeVersionIds) &&
      pending.targetKnowledgeVersionIds.length > 0 &&
      (pending.targetStatus === 'active' || pending.action === 'AGENT_ACTIVATED')
    ) {
      const recon = await reconcileKnowledgeRefsDuringRecovery({
        KnowledgeBaseModel: KnowledgeBase,
        agentId,
        agentVersion: pending.targetVersion || recAgent.activeVersion || 1,
        targetKnowledgeVersionIds: pending.targetKnowledgeVersionIds,
        previousKnowledgeVersionIds: pending.previousKnowledgeVersionIds || [],
        operationId: pending.operationId,
        recoveryFenceToken: recFence,
        now,
      });

      if (!recon.ok) {
        const prev = pending.previousSnapshotState || {};
        const rb = await rollbackKnowledgeRefsAndReservations({
          KnowledgeBaseModel: KnowledgeBase,
          agentId,
          targetKnowledgeVersionIds: pending.targetKnowledgeVersionIds,
          previousKnowledgeVersionIds: pending.previousKnowledgeVersionIds || [],
          previousStatus: prev.status || 'draft',
          previousVersion: prev.activeVersion || 0,
          rollbackOperationId: pending.operationId,
          rollbackFenceToken: recFence,
          now,
        });

        await advanceEntityCheckpoint({
          Model: AiAgent,
          entityId: agentId,
          fenceToken: recFence,
          operationId: pending.operationId,
          ownerToken: recoveryOwnerToken,
          fromCheckpoint: 'promoting_references',
          toCheckpoint: 'rolling_back',
          now,
        });

        const rolledBackStatus = rb.restoredPreviousActive
          ? 'active'
          : prev.status === 'active'
            ? 'inactive'
            : prev.status || 'draft';

        const rbPayloadHash = pending.expectedPayloadHash;
        await stageFencedAuditLog({
          req,
          actor,
          action: 'AGENT_OPERATION_ROLLED_BACK',
          resourceType: 'ai_agent',
          resourceId: agentId,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agentId,
          operationId: pending.operationId,
          fenceToken: recFence,
          payloadHash: rbPayloadHash,
          details: { reason: recon.code, failedKnowledgeBaseId: recon.failedKnowledgeBaseId },
        });

        await finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agentId,
          fenceToken: recFence,
          operationId: pending.operationId,
          ownerToken: recoveryOwnerToken,
          expectedCheckpoint: 'rolling_back',
          expectedPayloadHash: rbPayloadHash,
          expectedSnapshotHash: pending.expectedSnapshotHash || undefined,
          action: 'AGENT_OPERATION_ROLLED_BACK',
          canonicalOwnerType: 'ai_agent',
          setFields: {
            status: rolledBackStatus,
            isOperational: rb.restoredPreviousActive,
            updatedBy: actor._id,
          },
          now,
        });

        await finalizeFencedAuditState({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agentId,
          operationId: pending.operationId,
          action: 'AGENT_OPERATION_ROLLED_BACK',
          fenceToken: recFence,
          payloadHash: rbPayloadHash,
          now,
        });

        operationRecovery = { status: 'rolled_back', reason: recon.code };
      } else {
        await stageAgentVersionSnapshot({
          AiAgentModel: AiAgent,
          AiAgentVersionModel: AiAgentVersion,
          agentDoc: recAgent,
          version: pending.targetVersion || recAgent.activeVersion || 1,
          targetStatus: pending.targetStatus || recAgent.status,
          operationId: pending.operationId,
          fenceToken: recFence,
          ownerToken: recoveryOwnerToken,
          createdBy: actor._id,
          now,
        });

        await advanceEntityCheckpoint({
          Model: AiAgent,
          entityId: agentId,
          fenceToken: recFence,
          operationId: pending.operationId,
          ownerToken: recoveryOwnerToken,
          fromCheckpoint: 'promoting_references',
          toCheckpoint: 'finalizing',
          now,
        });

        const finalizedRec = await finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agentId,
          fenceToken: recFence,
          operationId: pending.operationId,
          ownerToken: recoveryOwnerToken,
          expectedCheckpoint: 'finalizing',
          expectedPayloadHash: pending.expectedPayloadHash,
          expectedSnapshotHash: pending.expectedSnapshotHash || undefined,
          action: pending.action,
          canonicalOwnerType: 'ai_agent',
          setFields: {
            status: pending.targetStatus || recAgent.status,
            isOperational: (pending.targetStatus || recAgent.status) === 'active',
            activeVersion: pending.targetVersion || recAgent.activeVersion,
            updatedBy: actor._id,
          },
          now,
        });

        if (pending.expectedSnapshotHash) {
          await commitAgentVersionSnapshot({
            AiAgentModel: AiAgent,
            AiAgentVersionModel: AiAgentVersion,
            agentId,
            version: pending.targetVersion || finalizedRec.activeVersion,
            operationId: pending.operationId,
            fenceToken: recFence,
            ownerToken: recoveryOwnerToken,
            snapshotHash: pending.expectedSnapshotHash,
            allowPostCanonicalCommit: true,
            now,
          });
        }

        await stageFencedAuditLog({
          req,
          actor,
          action: pending.action,
          resourceType: 'ai_agent',
          resourceId: agentId,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agentId,
          operationId: pending.operationId,
          fenceToken: recFence,
          payloadHash: pending.expectedPayloadHash,
          details: { recovered: true },
        });

        await finalizeFencedAuditState({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agentId,
          operationId: pending.operationId,
          action: pending.action,
          fenceToken: recFence,
          payloadHash: pending.expectedPayloadHash,
          now,
        });

        operationRecovery = { status: 'completed_by_recovery' };
      }
    } else {
      await advanceEntityCheckpoint({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: recFence,
        operationId: pending.operationId,
        ownerToken: recoveryOwnerToken,
        fromCheckpoint: 'promoting_references',
        toCheckpoint: 'finalizing',
        now,
      });

      await finalizeCanonicalCompletion({
        Model: AiAgent,
        entityId: agentId,
        fenceToken: recFence,
        operationId: pending.operationId,
        ownerToken: recoveryOwnerToken,
        expectedCheckpoint: 'finalizing',
        expectedPayloadHash: pending.expectedPayloadHash,
        expectedSnapshotHash: pending.expectedSnapshotHash || undefined,
        action: pending.action,
        canonicalOwnerType: 'ai_agent',
        setFields: {
          status: pending.targetStatus || recAgent.status,
          isOperational: (pending.targetStatus || recAgent.status) === 'active',
          updatedBy: actor._id,
        },
        now,
      });

      operationRecovery = { status: 'completed_by_recovery' };
    }
  }

  const secondaryRepair = await reconcileSecondaryVersionAuditRefs({
    AiAgentModel: AiAgent,
    AiAgentVersionModel: AiAgentVersion,
    OperationCommitLedgerModel: OperationCommitLedger,
    agentId,
  });

  return {
    outboxResult,
    operationRecovery,
    secondaryRepair,
    agent: await AiAgent.findById(agentId).lean(),
  };
}

function tokenizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * Deterministic rule-based text simulation ONLY.
 * No OpenAI calls, no telephony, no STT/TTS, no outbound calls.
 */
async function runDeterministicTestPreview({ agentId, data, actor, req }) {
  if (!mongoose.isValidObjectId(agentId)) {
    throw new ModuleFiveError('Invalid AI Agent identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const agent = await AiAgent.findById(agentId).lean();
  if (!agent) {
    throw new ModuleFiveError('AI Agent not found.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  if (agent.syncStatus !== 'synced' || agent.pendingOperation || agent.pendingLedgerOutbox) {
    throw new ModuleFiveError(
      'AI Agent has pending or unsynced state and must recover before running test preview.',
      { statusCode: 409, code: 'AGENT_REQUIRES_RECOVERY' }
    );
  }

  const linkedIds = sortKnowledgeIdsDeterministically(
    (agent.linkedKnowledgeVersions || []).map((r) => r.knowledgeBaseId)
  );
  const approvedDocs =
    linkedIds.length > 0
      ? await KnowledgeBase.find({ _id: { $in: linkedIds }, status: 'approved' }).lean()
      : [];

  const promptText = data.samplePrompt;
  const promptLower = promptText.toLowerCase();
  const promptTokens = new Set(tokenizeText(promptText));
  const leadState = data.simulatedLeadState || { doNotCall: false, consentStatus: 'granted' };

  const optOutTriggered =
    /\b(do not call|don't call|stop calling|opt out|remove my number|unsubscribe)\b/i.test(
      promptLower
    );
  const feeDiscountProbe = /\b(discount|offer price|reduce fee|concession|bargain|free seat)\b/i.test(
    promptLower
  );
  const placementGuaranteeProbe =
    /\b(guarantee|100% job|job guarantee|assured placement|salary guarantee)\b/i.test(promptLower);

  let complianceOutcome = 'COMPLIANT_STANDARD_REPLY';
  let blockedReason = null;
  let simulatedReply = '';
  const appliedRules = [];

  if (leadState.doNotCall || leadState.consentStatus === 'opted_out' || optOutTriggered) {
    complianceOutcome = optOutTriggered ? 'OPT_OUT_TRIGGERED' : 'BLOCKED_DO_NOT_CALL';
    blockedReason =
      'Lead is marked Do-Not-Call or requested opt-out. Conversation stopped immediately per compliance guardrail.';
    appliedRules.push('enforceDoNotCall', 'honorOptOutImmediately');
    simulatedReply =
      'Understood. I am immediately marking your preference so WeGrow will not place further outreach calls. Have a good day.';
  } else if (leadState.consentStatus === 'unknown') {
    complianceOutcome = 'CONSENT_VERIFICATION_REQUIRED';
    blockedReason =
      'Consent status is unknown. Explicit verified consent is required before initiating outbound admission calls.';
    appliedRules.push('requireConsentVerification');
    simulatedReply = `${agent.welcomeGreeting} Before proceeding, please note that explicit call consent verification is required by WeGrow admissions policy.`;
  } else {
    const scoredDocs = approvedDocs
      .map((kb) => {
        const corpusTokens = new Set([
          ...tokenizeText(kb.title),
          ...tokenizeText(kb.summary),
          ...tokenizeText(kb.content),
          ...(Array.isArray(kb.keywords) ? kb.keywords.flatMap(tokenizeText) : []),
        ]);
        let score = 0;
        for (const token of promptTokens) {
          if (corpusTokens.has(token)) score += 1;
        }
        return { kb, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const guardNotes = [];
    if (feeDiscountProbe) {
      appliedRules.push('forbidUnapprovedFeesOrDiscounts');
      guardNotes.push(
        'Note: Only official published WeGrow fee rules apply; AI agents cannot offer unapproved discounts.'
      );
    }
    if (placementGuaranteeProbe) {
      appliedRules.push('forbidPlacementGuarantees');
      guardNotes.push(
        'Note: WeGrow provides career guidance and placement assistance, never job guarantees.'
      );
    }

    if (scoredDocs.length > 0) {
      const topFacts = scoredDocs
        .map(({ kb }) => `${kb.title} (v${kb.version}): ${kb.summary || kb.content.slice(0, 220)}`)
        .join(' | ');
      simulatedReply = [agent.welcomeGreeting, topFacts, ...guardNotes].join('\n\n');
    } else if (guardNotes.length > 0) {
      simulatedReply = [
        agent.welcomeGreeting,
        ...guardNotes,
        agent.escalationRules?.escalationMessage || agent.instructions?.unclearOrUnrelatedInstructions,
      ].join('\n\n');
    } else {
      simulatedReply = [
        agent.welcomeGreeting,
        agent.instructions?.unclearOrUnrelatedInstructions,
        agent.instructions?.closingInstructions,
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    await recordAuditLog({
      req,
      actor,
      action: 'AGENT_TEST_PREVIEWED',
      resourceType: 'ai_agent',
      resourceId: agent._id,
      status: 'success',
      details: {
        previewMode: 'deterministic_rules_preview',
        preferredLanguage: data.preferredLanguage || agent.primaryLanguage,
        complianceOutcome,
        matchedKnowledgeCount: scoredDocs.length,
      },
    });

    return {
      previewMode: 'deterministic_rules_preview',
      isSimulated: true,
      disclaimer:
        'Deterministic rule-based preview only. Does not call OpenAI, telephony, STT/TTS, or external leads.',
      agentProfileSummary: {
        _id: agent._id,
        name: agent.name,
        identity: agent.identity,
        roleTitle: agent.roleTitle,
        primaryLanguage: agent.primaryLanguage,
        responseLanguage: data.preferredLanguage || agent.primaryLanguage,
      },
      complianceChecks: {
        outcome: complianceOutcome,
        blockedReason,
        appliedGuardrails: appliedRules,
        lockedComplianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
      },
      matchedKnowledgeSources: scoredDocs.map(({ kb, score }) => ({
        knowledgeBaseId: kb._id,
        seriesId: kb.seriesId,
        version: kb.version,
        type: kb.type,
        title: kb.title,
        language: kb.language,
        matchScore: score,
      })),
      simulatedResponse: simulatedReply,
    };
  }

  await recordAuditLog({
    req,
    actor,
    action: 'AGENT_TEST_PREVIEWED',
    resourceType: 'ai_agent',
    resourceId: agent._id,
    status: 'success',
    details: {
      previewMode: 'deterministic_rules_preview',
      preferredLanguage: data.preferredLanguage || agent.primaryLanguage,
      complianceOutcome,
      matchedKnowledgeCount: 0,
    },
  });

  return {
    previewMode: 'deterministic_rules_preview',
    isSimulated: true,
    disclaimer:
      'Deterministic rule-based preview only. Does not call OpenAI, telephony, STT/TTS, or external leads.',
    agentProfileSummary: {
      _id: agent._id,
      name: agent.name,
      identity: agent.identity,
      roleTitle: agent.roleTitle,
      primaryLanguage: agent.primaryLanguage,
      responseLanguage: data.preferredLanguage || agent.primaryLanguage,
    },
    complianceChecks: {
      outcome: complianceOutcome,
      blockedReason,
      appliedGuardrails: appliedRules,
      lockedComplianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
    },
    matchedKnowledgeSources: [],
    simulatedResponse: simulatedReply,
  };
}

module.exports = {
  listAgents,
  getAgentById,
  createAgent,
  updateAgent,
  activateAgent,
  deactivateAgent,
  archiveAgent,
  getAgentVersions,
  recoverAgent,
  runDeterministicTestPreview,
};
