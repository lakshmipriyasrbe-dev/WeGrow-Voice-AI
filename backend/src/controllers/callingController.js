const {
  processSimulatedTurn,
  listSessionTurns,
} = require('../services/conversationTurnService');
const { processSimulatedSpeechTurn } = require('../services/speechTurnService');
const {
  enqueueCompliantCall,
  dispatchNextQueuedCall,
  reconcileStaleAndPendingRecoveries,
  recoverStaleCallsCompat,
  cancelCallSession,
  sanitizeCallingHttpPayload,
} = require('../services/callingComplianceService');
const {
  listCallSessions,
  getCallSessionDetail,
  updateCallSessionFollowUp,
} = require('../services/callHistoryService');
const { runRecoverySchema } = require('../validators/callingValidator');

async function postQueueEnqueue(req, res, next) {
  try {
    const result = await enqueueCompliantCall({
      actor: req.user,
      payload: req.body,
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function postQueueDispatchNext(req, res, next) {
  try {
    const result = await dispatchNextQueuedCall({
      actor: req.user,
      payload: req.body,
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function postCallSessionTurn(req, res, next) {
  try {
    const result = await processSimulatedTurn({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      payload: req.body,
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function postCallSessionSpeechTurn(req, res, next) {
  try {
    const result = await processSimulatedSpeechTurn({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      payload: req.body,
      audioFile: req.file || null,
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function getCallSessionTurns(req, res, next) {
  try {
    const result = await listSessionTurns({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      query: req.query,
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function postCallingRecoveryRun(req, res, next) {
  try {
    const parsed = runRecoverySchema.parse(req.body || {});
    const summary = await reconcileStaleAndPendingRecoveries({
      actor: req.user,
      payload: parsed,
      req,
    });
    return res.status(200).json({
      recoveredStaleQueueCount: summary.recoveredStaleQueueCount,
      terminationsScanned: summary.terminationsScanned,
      terminationsCompleted: summary.terminationsCompleted,
      terminationsLostOnRestart: summary.terminationsLostOnRestart,
      terminationsFailed: summary.terminationsFailed,
      terminationsExhausted: summary.terminationsExhausted,
      terminationsSkipped: summary.terminationsSkipped,
      orphanedQueuesReconciled: summary.orphanedQueuesReconciled,
    });
  } catch (err) {
    return next(err);
  }
}

async function postCallingRecoverStale(req, res, next) {
  try {
    const result = await recoverStaleCallsCompat({
      actor: req.user,
      payload: req.body || {},
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postCallSessionCancel(req, res, next) {
  try {
    const result = await cancelCallSession({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      payload: req.body || {},
      req,
    });
    return res.status(200).json(sanitizeCallingHttpPayload(result));
  } catch (err) {
    return next(err);
  }
}

async function getCalls(req, res, next) {
  try {
    const result = await listCallSessions({
      actor: req.user,
      query: req.query || {},
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getCallDetail(req, res, next) {
  try {
    const result = await getCallSessionDetail({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function patchCallFollowUp(req, res, next) {
  try {
    const result = await updateCallSessionFollowUp({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      payload: req.body || {},
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  postQueueEnqueue,
  postQueueDispatchNext,
  postCallingRecoveryRun,
  postCallingRecoverStale,
  postCallSessionCancel,
  getCalls,
  getCallDetail,
  patchCallFollowUp,
  postCallSessionTurn,
  postCallSessionSpeechTurn,
  getCallSessionTurns,
};
