const mongoose = require('mongoose');
const OperationIdempotency = require('../models/OperationIdempotency');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const KnowledgeSeries = require('../models/KnowledgeSeries');
const KnowledgeBase = require('../models/KnowledgeBase');
const { ROLES } = require('../config/permissions');
const { ModuleFiveError } = require('../utils/aiAgentConstants');
const { projectKnowledgeForRole } = require('../utils/aiAgentLifecycle');
const { canArchiveKnowledgeVersion } = require('../utils/knowledgeCoordination');
const {
  DEFAULT_OPERATION_LEASE_MS,
  computePayloadHash,
  computeLeaseExpiry,
  createOperationId,
  createOwnerToken,
  acquireEntityOperationOwnership,
  finalizeCanonicalCompletion,
} = require('../utils/operationFencing');
const {
  acquireGlobalOperationIdempotency,
  completeIdempotencyRecord,
  failIdempotencyRecord,
  allocateSeriesRevisionVersion,
  recoverInterruptedSeriesAllocation,
} = require('../utils/idempotencyHelper');
const {
  stageFencedAuditLog,
  finalizeFencedAuditState,
  reconcileCanonicalCommitLedger,
} = require('../services/auditService');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugifyTitle(title) {
  const base = String(title || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return base || `series-${Date.now()}`;
}

function projectSeriesForStaff(series) {
  if (!series || !series.latestApprovedId) return null;
  return {
    _id: series._id,
    slug: series.slug,
    title: series.title,
    type: series.type,
    language: series.language,
    latestApprovedVersion: series.latestApprovedVersion,
    latestApprovedId: series.latestApprovedId,
    updatedAt: series.updatedAt,
  };
}

async function listKnowledgeSeries({ query, actor }) {
  const isAdmin = actor.role === ROLES.ADMIN;
  const page = query.page || 1;
  const limit = query.limit || 20;

  const filter = {};
  if (query.type) filter.type = query.type;
  if (query.language) filter.language = query.language;
  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ title: regex }, { slug: regex }];
  }

  if (!isAdmin) {
    filter.latestApprovedId = { $ne: null };
  }

  const [rawItems, total] = await Promise.all([
    KnowledgeSeries.find(filter)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    KnowledgeSeries.countDocuments(filter),
  ]);

  const items = isAdmin ? rawItems : rawItems.map(projectSeriesForStaff).filter(Boolean);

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

async function getKnowledgeSeriesDetail({ seriesId, actor }) {
  if (!mongoose.isValidObjectId(seriesId)) {
    throw new ModuleFiveError('Invalid KnowledgeSeries identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const isAdmin = actor.role === ROLES.ADMIN;
  const series = await KnowledgeSeries.findById(seriesId).lean();
  if (!series) {
    throw new ModuleFiveError('Knowledge series not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_SERIES_NOT_FOUND',
    });
  }

  if (!isAdmin && !series.latestApprovedId) {
    throw new ModuleFiveError('Forbidden: only series with approved knowledge are accessible.', {
      statusCode: 403,
      code: 'FORBIDDEN_KNOWLEDGE_ACCESS',
    });
  }

  const versionFilter = { seriesId: series._id };
  if (!isAdmin) {
    versionFilter.status = 'approved';
  }

  const rawVersions = await KnowledgeBase.find(versionFilter).sort({ version: -1 }).lean();
  const versions = isAdmin
    ? rawVersions
    : rawVersions.map((v) => projectKnowledgeForRole(v, actor.role)).filter(Boolean);

  return {
    series: isAdmin ? series : projectSeriesForStaff(series),
    versions,
  };
}

async function createKnowledgeSeries({ data, actor, req }) {
  const { idempotencyKey, ...payload } = data;
  const slug = payload.slug || `${slugifyTitle(payload.title)}-${Date.now().toString(36)}`;
  const payloadHash = computePayloadHash({
    slug: payload.slug || payload.title,
    type: payload.type,
    language: payload.language,
    title: payload.title,
    summary: payload.summary,
    content: payload.content,
    keywords: payload.keywords,
    courseDetails: payload.courseDetails,
    faqDetails: payload.faqDetails,
    policyDetails: payload.policyDetails,
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'knowledge_series:create',
    payloadHash,
    operationId: createOperationId('ksc'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'knowledge_series',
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
    let series = await KnowledgeSeries.findOne({ creationIdempotencyKey: idempotencyKey });
    if (!series) {
      series = await KnowledgeSeries.create({
        slug,
        title: payload.title,
        type: payload.type,
        language: payload.language,
        nextVersionNumber: 2,
        creationIdempotencyKey: idempotencyKey,
        creationPayloadHash: payloadHash,
        allocationState: 'pending_initial',
        syncStatus: 'pending_operation',
        operationFence: fenceToken,
        pendingOperation: {
          operationId,
          action: 'KNOWLEDGE_CREATED',
          fenceToken,
          ownerToken,
          leaseExpiresAt,
          startedAt: now,
          expectedPayloadHash: payloadHash,
          checkpoint: 'pending_operation',
          targetStatus: 'ready',
          targetVersion: 1,
        },
        pendingAllocation: {
          operationId,
          idempotencyKey,
          action: 'create_initial',
          ownerToken,
          fenceToken,
          leaseExpiresAt,
          reservedVersion: 1,
          expectedPayloadHash: payloadHash,
          startedAt: now,
        },
        createdBy: actor._id,
        updatedBy: actor._id,
      });
    } else if (series.allocationState === 'ready' && series.currentDraftId) {
      const existingDraft = await KnowledgeBase.findById(series.currentDraftId).lean();
      const snapshot = { series: series.toJSON(), draft: existingDraft };
      await completeIdempotencyRecord({
        OperationIdempotencyModel: OperationIdempotency,
        idempotencyKey,
        ownerToken,
        fenceToken,
        responseStatusCode: 201,
        responseSnapshot: snapshot,
      });
      return { replayed: false, statusCode: 201, ...snapshot };
    }

    await stageFencedAuditLog({
      req,
      actor,
      action: 'KNOWLEDGE_CREATED',
      resourceType: 'knowledge_series',
      resourceId: series._id,
      canonicalOwnerType: 'knowledge_series',
      canonicalOwnerId: series._id,
      operationId,
      fenceToken: series.operationFence,
      payloadHash,
      details: { title: series.title, type: series.type, language: series.language, version: 1 },
    });

    let draft = await KnowledgeBase.findOne({ seriesId: series._id, version: 1 });
    if (!draft) {
      draft = await KnowledgeBase.create({
        seriesId: series._id,
        version: 1,
        type: payload.type,
        title: payload.title,
        summary: payload.summary || '',
        content: payload.content,
        language: payload.language,
        keywords: payload.keywords || [],
        courseDetails: payload.courseDetails,
        faqDetails: payload.faqDetails,
        policyDetails: payload.policyDetails,
        status: 'draft',
        createdFromOperationId: operationId,
        createdBy: actor._id,
        updatedBy: actor._id,
      });
    }

    const finalizedSeries = await finalizeCanonicalCompletion({
      Model: KnowledgeSeries,
      entityId: series._id,
      fenceToken: series.operationFence,
      operationId,
      ownerToken: series.pendingOperation.ownerToken,
      expectedCheckpoint: 'pending_operation',
      expectedPayloadHash: payloadHash,
      action: 'KNOWLEDGE_CREATED',
      canonicalOwnerType: 'knowledge_series',
      setFields: {
        allocationState: 'ready',
        pendingAllocation: null,
        currentDraftVersion: 1,
        currentDraftId: draft._id,
        updatedBy: actor._id,
      },
      now: new Date(),
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeSeries,
      canonicalOwnerType: 'knowledge_series',
      canonicalOwnerId: series._id,
      operationId,
      action: 'KNOWLEDGE_CREATED',
      fenceToken: finalizedSeries.operationFence,
      payloadHash,
    });

    const snapshot = {
      series: finalizedSeries.toJSON(),
      draft: draft.toJSON(),
    };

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
      errorCode: err.code || 'SERIES_CREATE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function createKnowledgeRevision({ seriesId, data, actor, req }) {
  if (!mongoose.isValidObjectId(seriesId)) {
    throw new ModuleFiveError('Invalid KnowledgeSeries identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, ...overrides } = data;
  const payloadHash = computePayloadHash({ seriesId: String(seriesId), ...overrides });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'knowledge_series:revise',
    payloadHash,
    operationId: createOperationId('ksrev'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'knowledge_series',
    targetResourceId: seriesId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 201,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken: idemFence } = idem.record;

  try {
    const baseSeries = await KnowledgeSeries.findById(seriesId).lean();
    if (!baseSeries) {
      throw new ModuleFiveError('Knowledge series not found.', {
        statusCode: 404,
        code: 'KNOWLEDGE_SERIES_NOT_FOUND',
      });
    }

    const baseVersionDoc = baseSeries.latestApprovedId
      ? await KnowledgeBase.findById(baseSeries.latestApprovedId).lean()
      : await KnowledgeBase.findOne({ seriesId }).sort({ version: -1 }).lean();

    const alloc = await allocateSeriesRevisionVersion({
      KnowledgeSeriesModel: KnowledgeSeries,
      seriesId,
      operationId,
      idempotencyKey,
      ownerToken,
      expectedPayloadHash: payloadHash,
      updatedBy: actor._id,
    });

    await stageFencedAuditLog({
      req,
      actor,
      action: 'KNOWLEDGE_REVISED',
      resourceType: 'knowledge_series',
      resourceId: seriesId,
      canonicalOwnerType: 'knowledge_series',
      canonicalOwnerId: seriesId,
      operationId,
      fenceToken: alloc.fenceToken,
      payloadHash,
      details: {
        seriesTitle: baseSeries.title,
        newDraftVersion: alloc.allocatedVersion,
        sourceVersion: baseVersionDoc ? baseVersionDoc.version : null,
      },
    });

    const draft = await KnowledgeBase.create({
      seriesId,
      version: alloc.allocatedVersion,
      sourceVersion: baseVersionDoc ? baseVersionDoc.version : null,
      type: baseSeries.type,
      title: overrides.title || (baseVersionDoc && baseVersionDoc.title) || baseSeries.title,
      summary:
        overrides.summary !== undefined
          ? overrides.summary
          : (baseVersionDoc && baseVersionDoc.summary) || '',
      content: overrides.content || (baseVersionDoc && baseVersionDoc.content) || '',
      language:
        overrides.language || (baseVersionDoc && baseVersionDoc.language) || baseSeries.language,
      keywords:
        overrides.keywords !== undefined
          ? overrides.keywords
          : (baseVersionDoc && baseVersionDoc.keywords) || [],
      courseDetails:
        overrides.courseDetails !== undefined
          ? overrides.courseDetails
          : baseVersionDoc && baseVersionDoc.courseDetails,
      faqDetails:
        overrides.faqDetails !== undefined
          ? overrides.faqDetails
          : baseVersionDoc && baseVersionDoc.faqDetails,
      policyDetails:
        overrides.policyDetails !== undefined
          ? overrides.policyDetails
          : baseVersionDoc && baseVersionDoc.policyDetails,
      status: 'draft',
      createdFromOperationId: operationId,
      createdBy: actor._id,
      updatedBy: actor._id,
    });

    const finalizedSeries = await finalizeCanonicalCompletion({
      Model: KnowledgeSeries,
      entityId: seriesId,
      fenceToken: alloc.fenceToken,
      operationId,
      ownerToken,
      expectedCheckpoint: 'pending_operation',
      expectedPayloadHash: payloadHash,
      action: 'KNOWLEDGE_REVISED',
      canonicalOwnerType: 'knowledge_series',
      setFields: {
        allocationState: 'ready',
        pendingAllocation: null,
        currentDraftVersion: draft.version,
        currentDraftId: draft._id,
        updatedBy: actor._id,
      },
      now: new Date(),
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeSeries,
      canonicalOwnerType: 'knowledge_series',
      canonicalOwnerId: seriesId,
      operationId,
      action: 'KNOWLEDGE_REVISED',
      fenceToken: finalizedSeries.operationFence,
      payloadHash,
    });

    const snapshot = {
      series: finalizedSeries.toJSON(),
      draft: draft.toJSON(),
    };

    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      responseStatusCode: 201,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 201, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken: idemFence,
      errorCode: err.code || 'REVISION_CREATE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function listKnowledgeVersions({ query, actor }) {
  const isAdmin = actor.role === ROLES.ADMIN;
  const page = query.page || 1;
  const limit = query.limit || 20;

  if (!isAdmin && query.status && query.status !== 'approved') {
    throw new ModuleFiveError('Forbidden: Staff can access approved Knowledge versions only.', {
      statusCode: 403,
      code: 'FORBIDDEN_KNOWLEDGE_ACCESS',
    });
  }

  const filter = {};
  if (query.type) filter.type = query.type;
  if (query.language) filter.language = query.language;
  if (query.seriesId) filter.seriesId = query.seriesId;
  filter.status = isAdmin ? query.status || { $exists: true } : 'approved';

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ title: regex }, { summary: regex }, { keywords: regex }];
  }

  const [rawItems, total] = await Promise.all([
    KnowledgeBase.find(filter)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    KnowledgeBase.countDocuments(filter),
  ]);

  const items = isAdmin
    ? rawItems
    : rawItems.map((doc) => projectKnowledgeForRole(doc, actor.role)).filter(Boolean);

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

async function getKnowledgeById({ knowledgeId, actor }) {
  if (!mongoose.isValidObjectId(knowledgeId)) {
    throw new ModuleFiveError('Invalid KnowledgeBase identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const isAdmin = actor.role === ROLES.ADMIN;
  const doc = await KnowledgeBase.findById(knowledgeId).lean();
  if (!doc) {
    throw new ModuleFiveError('Knowledge version not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_NOT_FOUND',
    });
  }

  if (!isAdmin && doc.status !== 'approved') {
    throw new ModuleFiveError('Forbidden: Staff can access approved Knowledge versions only.', {
      statusCode: 403,
      code: 'FORBIDDEN_KNOWLEDGE_ACCESS',
    });
  }

  return {
    knowledge: isAdmin ? doc : projectKnowledgeForRole(doc, actor.role),
  };
}

async function updateKnowledgeDraft({ knowledgeId, data, actor, req }) {
  if (!mongoose.isValidObjectId(knowledgeId)) {
    throw new ModuleFiveError('Invalid KnowledgeBase identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, ...updates } = data;
  const effectiveKey =
    idempotencyKey || `kb-upd-${knowledgeId}-${computePayloadHash(updates).slice(0, 16)}`;
  const payloadHash = computePayloadHash({ knowledgeId: String(knowledgeId), ...updates });

  const existingCheck = await KnowledgeBase.findById(knowledgeId).lean();
  if (!existingCheck) {
    throw new ModuleFiveError('Knowledge version not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_NOT_FOUND',
    });
  }

  if (existingCheck.status !== 'draft') {
    throw new ModuleFiveError(
      `Cannot edit a "${existingCheck.status}" knowledge version. Approved and archived versions are immutable; create a new series revision instead.`,
      { statusCode: 409, code: 'KNOWLEDGE_IMMUTABLE' }
    );
  }

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey: effectiveKey,
    scope: 'knowledge_base:update_draft',
    payloadHash,
    operationId: createOperationId('kbupd'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'knowledge_base',
    targetResourceId: knowledgeId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken } = idem.record;

  try {
    const owned = await acquireEntityOperationOwnership({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      expectedStatuses: ['draft'],
      action: 'KNOWLEDGE_UPDATED',
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      initialCheckpoint: 'pending_operation',
    });

    await stageFencedAuditLog({
      req,
      actor,
      action: 'KNOWLEDGE_UPDATED',
      resourceType: 'knowledge_base',
      resourceId: knowledgeId,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      fenceToken: owned.operationFence,
      payloadHash,
      details: { version: owned.version, updatedFields: Object.keys(updates) },
    });

    const contentFields = await KnowledgeBase.findOneAndUpdate(
      {
        _id: knowledgeId,
        status: 'draft',
        operationFence: owned.operationFence,
      },
      {
        $set: {
          ...updates,
          updatedBy: actor._id,
        },
      },
      { new: true }
    );

    if (!contentFields) {
      throw new ModuleFiveError('Draft knowledge version could not be updated safely.', {
        statusCode: 409,
        code: 'KNOWLEDGE_UPDATE_CONFLICT',
      });
    }

    const finalized = await finalizeCanonicalCompletion({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      fenceToken: owned.operationFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'pending_operation',
      expectedPayloadHash: payloadHash,
      action: 'KNOWLEDGE_UPDATED',
      canonicalOwnerType: 'knowledge_base',
      setFields: { updatedBy: actor._id },
      now: new Date(),
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeBase,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      action: 'KNOWLEDGE_UPDATED',
      fenceToken: finalized.operationFence,
      payloadHash,
    });

    const snapshot = { knowledge: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey: effectiveKey,
      ownerToken,
      fenceToken,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey: effectiveKey,
      ownerToken,
      fenceToken,
      errorCode: err.code || 'KNOWLEDGE_UPDATE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function approveKnowledgeVersion({ knowledgeId, data, actor, req }) {
  if (!mongoose.isValidObjectId(knowledgeId)) {
    throw new ModuleFiveError('Invalid KnowledgeBase identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, reason } = data;
  const payloadHash = computePayloadHash({
    knowledgeId: String(knowledgeId),
    action: 'approve',
    reason: reason || '',
  });

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'knowledge_base:approve',
    payloadHash,
    operationId: createOperationId('kbapp'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'knowledge_base',
    targetResourceId: knowledgeId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken } = idem.record;

  try {
    const owned = await acquireEntityOperationOwnership({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      expectedStatuses: ['draft'],
      action: 'KNOWLEDGE_APPROVED',
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      initialCheckpoint: 'finalizing',
      targetStatus: 'approved',
    });

    await stageFencedAuditLog({
      req,
      actor,
      action: 'KNOWLEDGE_APPROVED',
      resourceType: 'knowledge_base',
      resourceId: knowledgeId,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      fenceToken: owned.operationFence,
      payloadHash,
      details: { version: owned.version, seriesId: String(owned.seriesId) },
    });

    const now = new Date();
    const approvedDoc = await KnowledgeBase.findOneAndUpdate(
      {
        _id: knowledgeId,
        status: 'draft',
        operationFence: owned.operationFence,
        'pendingOperation.operationId': operationId,
      },
      {
        $set: {
          status: 'approved',
          approvedAt: now,
          approvedBy: actor._id,
          updatedBy: actor._id,
        },
      },
      { new: true }
    );

    if (!approvedDoc) {
      throw new ModuleFiveError('Concurrent modification prevented knowledge approval.', {
        statusCode: 409,
        code: 'KNOWLEDGE_APPROVAL_CONFLICT',
      });
    }

    const finalized = await finalizeCanonicalCompletion({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      fenceToken: owned.operationFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      action: 'KNOWLEDGE_APPROVED',
      canonicalOwnerType: 'knowledge_base',
      setFields: { status: 'approved', updatedBy: actor._id },
      now,
    });

    await KnowledgeSeries.updateOne(
      { _id: approvedDoc.seriesId },
      {
        $set: {
          latestApprovedVersion: approvedDoc.version,
          latestApprovedId: approvedDoc._id,
          currentDraftVersion: null,
          currentDraftId: null,
          updatedBy: actor._id,
        },
      }
    );

    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeBase,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      action: 'KNOWLEDGE_APPROVED',
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { knowledge: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      errorCode: err.code || 'KNOWLEDGE_APPROVAL_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function archiveKnowledgeVersion({ knowledgeId, data, actor, req }) {
  if (!mongoose.isValidObjectId(knowledgeId)) {
    throw new ModuleFiveError('Invalid KnowledgeBase identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const { idempotencyKey, reason } = data;
  const payloadHash = computePayloadHash({
    knowledgeId: String(knowledgeId),
    action: 'archive',
    reason: reason || '',
  });

  const existingDoc = await KnowledgeBase.findById(knowledgeId).lean();
  if (!existingDoc) {
    throw new ModuleFiveError('Knowledge version not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_NOT_FOUND',
    });
  }

  const archiveEligibility = canArchiveKnowledgeVersion(existingDoc);
  if (!archiveEligibility.allowed) {
    throw new ModuleFiveError(archiveEligibility.message, {
      statusCode: 409,
      code: archiveEligibility.code,
    });
  }

  const idem = await acquireGlobalOperationIdempotency({
    OperationIdempotencyModel: OperationIdempotency,
    idempotencyKey,
    scope: 'knowledge_base:archive',
    payloadHash,
    operationId: createOperationId('kbarc'),
    ownerToken: createOwnerToken(),
    targetResourceType: 'knowledge_base',
    targetResourceId: knowledgeId,
    createdBy: actor._id,
  });

  if (idem.mode === 'replay') {
    return {
      replayed: true,
      statusCode: idem.record.responseStatusCode || 200,
      ...idem.record.responseSnapshot,
    };
  }

  const { operationId, ownerToken, fenceToken } = idem.record;

  try {
    const owned = await acquireEntityOperationOwnership({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      expectedStatuses: ['approved'],
      action: 'KNOWLEDGE_ARCHIVED',
      operationId,
      ownerToken,
      expectedPayloadHash: payloadHash,
      initialCheckpoint: 'finalizing',
      targetStatus: 'archived',
    });

    await stageFencedAuditLog({
      req,
      actor,
      action: 'KNOWLEDGE_ARCHIVED',
      resourceType: 'knowledge_base',
      resourceId: knowledgeId,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      fenceToken: owned.operationFence,
      payloadHash,
      details: { version: owned.version, reason: reason || '' },
    });

    const now = new Date();
    // Atomic archival guard ensures zero activeAgentRefs and zero pendingReservations at transition time.
    const archivedDoc = await KnowledgeBase.findOneAndUpdate(
      {
        _id: knowledgeId,
        status: 'approved',
        operationFence: owned.operationFence,
        'pendingOperation.operationId': operationId,
        'pendingOperation.ownerToken': ownerToken,
        'pendingOperation.leaseExpiresAt': { $gt: now },
        activeAgentRefs: { $size: 0 },
        pendingReservations: { $size: 0 },
      },
      {
        $set: {
          status: 'archived',
          archivedAt: now,
          archivedBy: actor._id,
          updatedBy: actor._id,
        },
      },
      { new: true }
    );

    if (!archivedDoc) {
      throw new ModuleFiveError(
        'Cannot archive knowledge version because an active AI Agent reference or pending reservation appeared concurrently.',
        { statusCode: 409, code: 'KNOWLEDGE_ARCHIVE_CONFLICT' }
      );
    }

    const finalized = await finalizeCanonicalCompletion({
      Model: KnowledgeBase,
      entityId: knowledgeId,
      fenceToken: owned.operationFence,
      operationId,
      ownerToken,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHash,
      action: 'KNOWLEDGE_ARCHIVED',
      canonicalOwnerType: 'knowledge_base',
      setFields: { status: 'archived', updatedBy: actor._id },
      now,
    });

    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeBase,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: knowledgeId,
      operationId,
      action: 'KNOWLEDGE_ARCHIVED',
      fenceToken: finalized.operationFence,
      payloadHash,
      now,
    });

    const snapshot = { knowledge: finalized.toJSON() };
    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      responseStatusCode: 200,
      responseSnapshot: snapshot,
    });

    return { replayed: false, statusCode: 200, ...snapshot };
  } catch (err) {
    await failIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey,
      ownerToken,
      fenceToken,
      errorCode: err.code || 'KNOWLEDGE_ARCHIVE_FAILED',
      errorMessage: err.message,
    });
    throw err;
  }
}

async function recoverKnowledgeSeries({ seriesId }) {
  if (!mongoose.isValidObjectId(seriesId)) {
    throw new ModuleFiveError('Invalid KnowledgeSeries identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const series = await KnowledgeSeries.findById(seriesId).lean();
  if (!series) {
    throw new ModuleFiveError('Knowledge series not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_SERIES_NOT_FOUND',
    });
  }

  const outboxResult = await reconcileCanonicalCommitLedger({
    canonicalOwnerModel: KnowledgeSeries,
    canonicalOwnerType: 'knowledge_series',
    canonicalOwnerId: seriesId,
    OperationCommitLedgerModel: OperationCommitLedger,
  });

  let allocationResult = null;
  if (series.pendingAllocation) {
    allocationResult = await recoverInterruptedSeriesAllocation({
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      seriesId,
    });
  }

  return {
    outboxResult,
    allocationResult,
    series: await KnowledgeSeries.findById(seriesId).lean(),
  };
}

async function recoverKnowledgeVersion({ knowledgeId }) {
  if (!mongoose.isValidObjectId(knowledgeId)) {
    throw new ModuleFiveError('Invalid KnowledgeBase identifier.', {
      statusCode: 400,
      code: 'INVALID_ID',
    });
  }

  const doc = await KnowledgeBase.findById(knowledgeId).lean();
  if (!doc) {
    throw new ModuleFiveError('Knowledge version not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_NOT_FOUND',
    });
  }

  const outboxResult = await reconcileCanonicalCommitLedger({
    canonicalOwnerModel: KnowledgeBase,
    canonicalOwnerType: 'knowledge_base',
    canonicalOwnerId: knowledgeId,
    OperationCommitLedgerModel: OperationCommitLedger,
  });

  return {
    outboxResult,
    knowledge: await KnowledgeBase.findById(knowledgeId).lean(),
  };
}

module.exports = {
  listKnowledgeSeries,
  getKnowledgeSeriesDetail,
  createKnowledgeSeries,
  createKnowledgeRevision,
  listKnowledgeVersions,
  getKnowledgeById,
  updateKnowledgeDraft,
  approveKnowledgeVersion,
  archiveKnowledgeVersion,
  recoverKnowledgeSeries,
  recoverKnowledgeVersion,
};
