const { ModuleFiveError } = require('./aiAgentConstants');

function sortKnowledgeIdsDeterministically(ids = []) {
  return [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );
}

/**
 * Reserves every target approved KnowledgeBase version in deterministic ID order.
 * Releases already-acquired reservations cleanly if any reservation fails partway.
 */
async function reserveKnowledgeVersions({
  KnowledgeBaseModel,
  knowledgeBaseIds,
  agentId,
  operationId,
  fenceToken,
  leaseExpiresAt,
  now = new Date(),
}) {
  const sortedIds = sortKnowledgeIdsDeterministically(knowledgeBaseIds);
  if (sortedIds.length === 0) {
    throw new ModuleFiveError('At least one approved knowledge version must be reserved.', {
      statusCode: 400,
      code: 'KNOWLEDGE_REQUIRED',
    });
  }

  const agentIdStr = String(agentId);
  const acquiredIds = [];

  for (const kbId of sortedIds) {
    const reserved = await KnowledgeBaseModel.findOneAndUpdate(
      {
        _id: kbId,
        status: 'approved',
        syncStatus: 'synced',
        pendingReservations: {
          $not: {
            $elemMatch: {
              agentId: agentIdStr,
              operationId,
              fenceToken,
            },
          },
        },
      },
      {
        $push: {
          pendingReservations: {
            agentId: agentIdStr,
            operationId,
            fenceToken,
            reservedAt: now,
            leaseExpiresAt,
          },
        },
      },
      { new: true }
    );

    if (!reserved) {
      // Distinguish idempotent re-check from unavailable/archived target
      const existingSame = await KnowledgeBaseModel.findOne({
        _id: kbId,
        status: 'approved',
        pendingReservations: {
          $elemMatch: { agentId: agentIdStr, operationId, fenceToken },
        },
      }).lean();

      if (existingSame) {
        acquiredIds.push(kbId);
        continue;
      }

      await releaseKnowledgeReservations({
        KnowledgeBaseModel,
        knowledgeBaseIds: acquiredIds,
        agentId: agentIdStr,
        operationId,
        fenceToken,
      });

      throw new ModuleFiveError(
        `Knowledge version "${kbId}" could not be reserved (must be approved and synced).`,
        {
          statusCode: 409,
          code: 'KNOWLEDGE_RESERVATION_FAILED',
          details: { failedKnowledgeBaseId: kbId },
        }
      );
    }

    acquiredIds.push(kbId);
  }

  return acquiredIds;
}

async function releaseKnowledgeReservations({
  KnowledgeBaseModel,
  knowledgeBaseIds,
  agentId,
  operationId,
  fenceToken,
}) {
  const sortedIds = sortKnowledgeIdsDeterministically(knowledgeBaseIds);
  const agentIdStr = String(agentId);

  for (const kbId of sortedIds) {
    await KnowledgeBaseModel.updateOne(
      { _id: kbId },
      {
        $pull: {
          pendingReservations: {
            agentId: agentIdStr,
            operationId,
            fenceToken,
          },
        },
      }
    );
  }
}

/**
 * Fenced promotion: promotes ONLY the reservation matching exact (agentId, operationId, fenceToken).
 * An old worker holding an outdated fenceToken cannot promote a recovery reservation.
 */
async function promoteKnowledgeReservation({
  KnowledgeBaseModel,
  knowledgeBaseId,
  agentId,
  agentVersion,
  operationId,
  fenceToken,
  now = new Date(),
}) {
  const agentIdStr = String(agentId);

  const promoted = await KnowledgeBaseModel.findOneAndUpdate(
    {
      _id: knowledgeBaseId,
      status: 'approved',
      pendingReservations: {
        $elemMatch: {
          agentId: agentIdStr,
          operationId,
          fenceToken,
        },
      },
      activeAgentRefs: {
        $not: {
          $elemMatch: {
            agentId: agentIdStr,
            operationId,
            fenceToken,
          },
        },
      },
    },
    {
      $pull: {
        pendingReservations: {
          agentId: agentIdStr,
          operationId,
          fenceToken,
        },
      },
      $push: {
        activeAgentRefs: {
          agentId: agentIdStr,
          agentVersion,
          operationId,
          fenceToken,
          activatedAt: now,
        },
      },
    },
    { new: true }
  );

  if (!promoted) {
    throw new ModuleFiveError(
      `Failed to promote KnowledgeBase "${knowledgeBaseId}" reservation for exact fenceToken ${fenceToken}.`,
      { statusCode: 409, code: 'KNOWLEDGE_PROMOTION_FENCED_OUT' }
    );
  }

  return promoted;
}

/**
 * Exact-fenced release of activeAgentRefs; stale workers with an older fenceToken match nothing.
 */
async function releaseActiveAgentRef({
  KnowledgeBaseModel,
  knowledgeBaseId,
  agentId,
  operationId,
  fenceToken,
}) {
  const agentIdStr = String(agentId);
  const res = await KnowledgeBaseModel.updateOne(
    {
      _id: knowledgeBaseId,
      activeAgentRefs: {
        $elemMatch: {
          agentId: agentIdStr,
          operationId,
          fenceToken,
        },
      },
    },
    {
      $pull: {
        activeAgentRefs: {
          agentId: agentIdStr,
          operationId,
          fenceToken,
        },
      },
    }
  );
  return { modifiedCount: res.modifiedCount || 0 };
}

/**
 * Recovery reconciliation driven strictly by durable AiAgent.pendingOperation intent.
 * Reconstructs missing active refs even if a stale worker released them mid-recovery,
 * removes stale lower-fence active refs/reservations created during takeover races,
 * and aborts cleanly (without partial operational activation) if any target KB became non-approved.
 */
async function reconcileKnowledgeRefsDuringRecovery({
  KnowledgeBaseModel,
  agentId,
  agentVersion,
  targetKnowledgeVersionIds,
  previousKnowledgeVersionIds = [],
  operationId,
  recoveryFenceToken,
  now = new Date(),
}) {
  const agentIdStr = String(agentId);
  const sortedTargetIds = sortKnowledgeIdsDeterministically(targetKnowledgeVersionIds);
  const targetSet = new Set(sortedTargetIds);
  const sortedPrevIds = sortKnowledgeIdsDeterministically(previousKnowledgeVersionIds);

  for (const kbId of sortedTargetIds) {
    const kb = await KnowledgeBaseModel.findById(kbId).lean();
    if (!kb || kb.status !== 'approved') {
      return {
        ok: false,
        code: 'TARGET_KNOWLEDGE_UNAVAILABLE',
        failedKnowledgeBaseId: kbId,
        message: `Target KnowledgeBase "${kbId}" is unavailable or no longer approved.`,
      };
    }

    // Remove any stale lower-fence or same-operation reservations/activeRefs for this agent
    // and ensure an exact recovery-fenced activeAgentRef exists.
    await KnowledgeBaseModel.updateOne(
      { _id: kbId, status: 'approved' },
      {
        $pull: {
          pendingReservations: {
            agentId: agentIdStr,
            fenceToken: { $lte: recoveryFenceToken },
          },
          activeAgentRefs: {
            agentId: agentIdStr,
            fenceToken: { $lt: recoveryFenceToken },
          },
        },
      }
    );

    const ensured = await KnowledgeBaseModel.findOneAndUpdate(
      {
        _id: kbId,
        status: 'approved',
        activeAgentRefs: {
          $not: {
            $elemMatch: {
              agentId: agentIdStr,
              operationId,
              fenceToken: recoveryFenceToken,
            },
          },
        },
      },
      {
        $push: {
          activeAgentRefs: {
            agentId: agentIdStr,
            agentVersion,
            operationId,
            fenceToken: recoveryFenceToken,
            activatedAt: now,
          },
        },
      },
      { new: true }
    );

    if (!ensured) {
      const verifyNow = await KnowledgeBaseModel.findOne({
        _id: kbId,
        status: 'approved',
        activeAgentRefs: {
          $elemMatch: {
            agentId: agentIdStr,
            operationId,
            fenceToken: recoveryFenceToken,
          },
        },
      }).lean();

      if (!verifyNow) {
        return {
          ok: false,
          code: 'TARGET_KNOWLEDGE_UNAVAILABLE',
          failedKnowledgeBaseId: kbId,
          message: `KnowledgeBase "${kbId}" changed status during recovery reconciliation.`,
        };
      }
    }
  }

  // Clean up previous references no longer in the target knowledge set
  const obsoleteIds = sortedPrevIds.filter((id) => !targetSet.has(id));
  for (const oldKbId of obsoleteIds) {
    await KnowledgeBaseModel.updateOne(
      { _id: oldKbId },
      {
        $pull: {
          pendingReservations: { agentId: agentIdStr },
          activeAgentRefs: {
            agentId: agentIdStr,
            fenceToken: { $lt: recoveryFenceToken },
          },
        },
      }
    );
  }

  return { ok: true, reconciledIds: sortedTargetIds };
}

/**
 * Safe cleanup/rollback helper when a target KB becomes unavailable or archived mid-activation/recovery.
 * Never leaves partial target refs; only preserves previous refs if previousVersion >= 1 and all previous KBs remain approved.
 */
async function rollbackKnowledgeRefsAndReservations({
  KnowledgeBaseModel,
  agentId,
  targetKnowledgeVersionIds = [],
  previousKnowledgeVersionIds = [],
  previousStatus = 'draft',
  previousVersion = 0,
  rollbackOperationId,
  rollbackFenceToken,
  now = new Date(),
}) {
  const agentIdStr = String(agentId);
  const allAffected = sortKnowledgeIdsDeterministically([
    ...targetKnowledgeVersionIds,
    ...previousKnowledgeVersionIds,
  ]);

  // Clear all pending reservations and target refs created for this failed operation
  for (const kbId of allAffected) {
    await KnowledgeBaseModel.updateOne(
      { _id: kbId },
      {
        $pull: {
          pendingReservations: {
            agentId: agentIdStr,
            fenceToken: { $lte: rollbackFenceToken },
          },
          activeAgentRefs: {
            agentId: agentIdStr,
            fenceToken: { $lte: rollbackFenceToken },
          },
        },
      }
    );
  }

  const sortedPrev = sortKnowledgeIdsDeterministically(previousKnowledgeVersionIds);
  let restoredPreviousActive = false;

  if (previousStatus === 'active' && previousVersion >= 1 && sortedPrev.length > 0) {
    const prevDocs = await KnowledgeBaseModel.find({
      _id: { $in: sortedPrev },
      status: 'approved',
    }).lean();

    if (prevDocs.length === sortedPrev.length) {
      for (const prevId of sortedPrev) {
        await KnowledgeBaseModel.updateOne(
          { _id: prevId, status: 'approved' },
          {
            $push: {
              activeAgentRefs: {
                agentId: agentIdStr,
                agentVersion: previousVersion,
                operationId: rollbackOperationId,
                fenceToken: rollbackFenceToken,
                activatedAt: now,
              },
            },
          }
        );
      }
      restoredPreviousActive = true;
    }
  }

  return { restoredPreviousActive };
}

function canArchiveKnowledgeVersion(knowledgeDoc) {
  if (!knowledgeDoc || knowledgeDoc.status !== 'approved') {
    return {
      allowed: false,
      code: 'INVALID_ARCHIVE_STATUS',
      message: 'Only approved knowledge versions can be archived.',
    };
  }
  if (Array.isArray(knowledgeDoc.activeAgentRefs) && knowledgeDoc.activeAgentRefs.length > 0) {
    return {
      allowed: false,
      code: 'KNOWLEDGE_REFERENCED_BY_ACTIVE_AGENT',
      message: 'Cannot archive a knowledge version referenced by one or more active AI Agents.',
    };
  }
  if (
    Array.isArray(knowledgeDoc.pendingReservations) &&
    knowledgeDoc.pendingReservations.length > 0
  ) {
    return {
      allowed: false,
      code: 'KNOWLEDGE_HAS_PENDING_RESERVATION',
      message: 'Cannot archive a knowledge version with a pending AI Agent activation reservation.',
    };
  }
  return { allowed: true, code: null, message: null };
}

module.exports = {
  sortKnowledgeIdsDeterministically,
  reserveKnowledgeVersions,
  releaseKnowledgeReservations,
  promoteKnowledgeReservation,
  releaseActiveAgentRef,
  reconcileKnowledgeRefsDuringRecovery,
  rollbackKnowledgeRefsAndReservations,
  canArchiveKnowledgeVersion,
};
