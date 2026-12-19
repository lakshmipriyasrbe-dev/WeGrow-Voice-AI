const {
  createKnowledgeSeriesSchema,
  createKnowledgeRevisionSchema,
  updateKnowledgeDraftSchema,
  knowledgeLifecycleSchema,
  listKnowledgeQuerySchema,
} = require('../validators/aiAgentValidator');
const {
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
} = require('../services/knowledgeService');

async function getKnowledgeSeriesList(req, res, next) {
  try {
    const query = listKnowledgeQuerySchema.parse(req.query);
    const result = await listKnowledgeSeries({ query, actor: req.user });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getKnowledgeSeries(req, res, next) {
  try {
    const result = await getKnowledgeSeriesDetail({
      seriesId: req.params.seriesId,
      actor: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postKnowledgeSeries(req, res, next) {
  try {
    const data = createKnowledgeSeriesSchema.parse(req.body);
    const result = await createKnowledgeSeries({ data, actor: req.user, req });
    return res.status(result.statusCode || 201).json({
      message: result.replayed
        ? 'Knowledge series creation replayed cleanly.'
        : 'Knowledge series created successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postKnowledgeRevision(req, res, next) {
  try {
    const data = createKnowledgeRevisionSchema.parse(req.body);
    const result = await createKnowledgeRevision({
      seriesId: req.params.seriesId,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 201).json({
      message: result.replayed
        ? 'Knowledge revision creation replayed cleanly.'
        : 'Knowledge draft revision created successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getKnowledgeList(req, res, next) {
  try {
    const query = listKnowledgeQuerySchema.parse(req.query);
    const result = await listKnowledgeVersions({ query, actor: req.user });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getKnowledgeVersion(req, res, next) {
  try {
    const result = await getKnowledgeById({
      knowledgeId: req.params.id,
      actor: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function patchKnowledgeDraft(req, res, next) {
  try {
    const data = updateKnowledgeDraftSchema.parse(req.body);
    const result = await updateKnowledgeDraft({
      knowledgeId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'Knowledge draft updated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postApproveKnowledge(req, res, next) {
  try {
    const data = knowledgeLifecycleSchema.parse(req.body);
    const result = await approveKnowledgeVersion({
      knowledgeId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'Knowledge version approved successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postArchiveKnowledge(req, res, next) {
  try {
    const data = knowledgeLifecycleSchema.parse(req.body);
    const result = await archiveKnowledgeVersion({
      knowledgeId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'Knowledge version archived successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postRecoverKnowledgeSeries(req, res, next) {
  try {
    const result = await recoverKnowledgeSeries({ seriesId: req.params.seriesId });
    return res.status(200).json({
      message: 'Knowledge series recovery completed.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postRecoverKnowledgeVersion(req, res, next) {
  try {
    const result = await recoverKnowledgeVersion({ knowledgeId: req.params.id });
    return res.status(200).json({
      message: 'Knowledge version recovery completed.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getKnowledgeSeriesList,
  getKnowledgeSeries,
  postKnowledgeSeries,
  postKnowledgeRevision,
  getKnowledgeList,
  getKnowledgeVersion,
  patchKnowledgeDraft,
  postApproveKnowledge,
  postArchiveKnowledge,
  postRecoverKnowledgeSeries,
  postRecoverKnowledgeVersion,
};
