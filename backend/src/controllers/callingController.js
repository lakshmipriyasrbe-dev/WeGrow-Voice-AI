const {
  processSimulatedTurn,
  listSessionTurns,
} = require('../services/conversationTurnService');
const { processSimulatedSpeechTurn } = require('../services/speechTurnService');

async function postCallSessionTurn(req, res, next) {
  try {
    const result = await processSimulatedTurn({
      actor: req.user,
      callSessionId: req.params.callSessionId,
      payload: req.body,
      req,
    });
    return res.status(200).json(result);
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
    return res.status(200).json(result);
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
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  postCallSessionTurn,
  postCallSessionSpeechTurn,
  getCallSessionTurns,
};
