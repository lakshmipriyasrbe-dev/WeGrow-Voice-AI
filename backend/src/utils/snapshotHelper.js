const { ModuleFiveError } = require('./aiAgentConstants');
const { computeAgentSnapshotHash } = require('./operationFencing');

function buildAgentConfigSnapshot(agentDoc, { version, status }) {
  const plain =
    typeof agentDoc.toObject === 'function'
      ? agentDoc.toObject({ depopulate: true })
      : agentDoc;

  return {
    agentId: String(plain._id),
    version,
    status,
    name: plain.name,
    slug: plain.slug,
    description: plain.description || '',
    identity: plain.identity,
    roleTitle: plain.roleTitle,
    personalityStyle: plain.personalityStyle,
    welcomeGreeting: plain.welcomeGreeting,
    primaryLanguage: plain.primaryLanguage,
    supportedLanguages: [...(plain.supportedLanguages || [])],
    languageSwitchingMode: plain.languageSwitchingMode,
    instructions: plain.instructions,
    escalationRules: plain.escalationRules,
    complianceGuardrails: plain.complianceGuardrails,
    linkedKnowledgeVersions: [...(plain.linkedKnowledgeVersions || [])].map((ref) => ({
      knowledgeBaseId: String(ref.knowledgeBaseId),
      seriesId: String(ref.seriesId),
      version: ref.version,
      type: ref.type,
      title: ref.title,
      language: ref.language,
    })),
  };
}

/**
 * Stages a deterministic generation-scoped AiAgentVersion snapshot only while ownership lease is valid.
 */
async function stageAgentVersionSnapshot({
  AiAgentModel,
  AiAgentVersionModel,
  agentDoc,
  version,
  targetStatus,
  operationId,
  fenceToken,
  ownerToken,
  createdBy = null,
  now = new Date(),
}) {
  // Verify live unexpired ownership right before writing staged snapshot
  const owned = await AiAgentModel.findOne({
    _id: agentDoc._id,
    operationFence: fenceToken,
    'pendingOperation.operationId': operationId,
    'pendingOperation.ownerToken': ownerToken,
    'pendingOperation.leaseExpiresAt': { $gt: now },
  }).lean();

  if (!owned) {
    throw new ModuleFiveError(
      'Cannot stage version snapshot: ownership lost or operation lease expired.',
      { statusCode: 409, code: 'OPERATION_FENCED_OUT' }
    );
  }

  const configSnapshot = buildAgentConfigSnapshot(agentDoc, { version, status: targetStatus });
  const snapshotHash = computeAgentSnapshotHash(configSnapshot);

  try {
    const staged = await AiAgentVersionModel.findOneAndUpdate(
      {
        agentId: agentDoc._id,
        version,
        operationId,
        fenceToken,
      },
      {
        $setOnInsert: {
          agentId: agentDoc._id,
          version,
          operationId,
          fenceToken,
          commitState: 'staged',
          snapshotHash,
          configSnapshot,
          createdBy,
        },
      },
      { upsert: true, new: true }
    );

    if (staged.snapshotHash !== snapshotHash) {
      throw new ModuleFiveError(
        'Existing staged snapshot hash mismatches deterministic payload.',
        { statusCode: 409, code: 'SNAPSHOT_HASH_CONFLICT' }
      );
    }

    return staged;
  } catch (err) {
    if (err.code === 11000) {
      throw new ModuleFiveError('Staged snapshot generation key already exists.', {
        statusCode: 409,
        code: 'SNAPSHOT_STAGING_CONFLICT',
      });
    }
    throw err;
  }
}

/**
 * Commits a staged snapshot through a fenced ownership check, superseding stale staged rows first.
 */
async function commitAgentVersionSnapshot({
  AiAgentModel,
  AiAgentVersionModel,
  agentId,
  version,
  operationId,
  fenceToken,
  ownerToken,
  snapshotHash,
  historicalAuditRef = null,
  allowPostCanonicalCommit = false,
  now = new Date(),
}) {
  const agent = await AiAgentModel.findById(agentId).lean();
  if (!agent) {
    throw new ModuleFiveError('Agent not found while committing snapshot.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  const ownsPending =
    agent.operationFence === fenceToken &&
    agent.pendingOperation &&
    agent.pendingOperation.operationId === operationId &&
    agent.pendingOperation.ownerToken === ownerToken &&
    new Date(agent.pendingOperation.leaseExpiresAt).getTime() > now.getTime();

  const matchesCanonicalCommit =
    allowPostCanonicalCommit &&
    agent.lastCompletedOperation &&
    agent.lastCompletedOperation.operationId === operationId &&
    agent.lastCompletedOperation.fenceToken === fenceToken;

  if (!ownsPending && !matchesCanonicalCommit) {
    throw new ModuleFiveError(
      'Cannot commit snapshot: stale fence token, expired lease, or lost ownership.',
      { statusCode: 409, code: 'SNAPSHOT_COMMIT_FENCED_OUT' }
    );
  }

  await AiAgentVersionModel.updateMany(
    {
      agentId,
      version,
      commitState: 'staged',
      $or: [{ operationId: { $ne: operationId } }, { fenceToken: { $lt: fenceToken } }],
    },
    {
      $set: {
        commitState: 'superseded',
        supersededAt: now,
      },
    }
  );

  const committed = await AiAgentVersionModel.findOneAndUpdate(
    {
      agentId,
      version,
      operationId,
      fenceToken,
      snapshotHash,
      commitState: { $in: ['staged', 'committed'] },
    },
    {
      $set: {
        commitState: 'committed',
        committedAt: now,
        ...(historicalAuditRef ? { historicalAuditRef, secondaryReferenceDrift: false } : {}),
      },
    },
    { new: true }
  );

  if (!committed) {
    throw new ModuleFiveError(
      'Staged snapshot not found or could not be committed for the active fence.',
      { statusCode: 409, code: 'SNAPSHOT_COMMIT_FAILED' }
    );
  }

  return committed;
}

module.exports = {
  buildAgentConfigSnapshot,
  stageAgentVersionSnapshot,
  commitAgentVersionSnapshot,
};
