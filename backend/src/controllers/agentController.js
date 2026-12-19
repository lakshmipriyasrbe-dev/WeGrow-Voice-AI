const {
  createAgentSchema,
  updateAgentSchema,
  agentLifecycleSchema,
  agentTestPreviewSchema,
  listAgentsQuerySchema,
} = require('../validators/aiAgentValidator');
const {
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
} = require('../services/agentService');

async function getAgents(req, res, next) {
  try {
    const query = listAgentsQuerySchema.parse(req.query);
    const result = await listAgents({ query, actor: req.user });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getAgent(req, res, next) {
  try {
    const result = await getAgentById({
      agentId: req.params.id,
      actor: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postAgent(req, res, next) {
  try {
    const data = createAgentSchema.parse(req.body);
    const result = await createAgent({ data, actor: req.user, req });
    return res.status(result.statusCode || 201).json({
      message: result.replayed
        ? 'AI Agent creation replayed cleanly.'
        : 'AI Agent created successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function patchAgent(req, res, next) {
  try {
    const data = updateAgentSchema.parse(req.body);
    const result = await updateAgent({
      agentId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: result.replayed
        ? 'AI Agent update replayed cleanly.'
        : 'AI Agent updated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postActivateAgent(req, res, next) {
  try {
    const data = agentLifecycleSchema.parse(req.body);
    const result = await activateAgent({
      agentId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'AI Agent activated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postDeactivateAgent(req, res, next) {
  try {
    const data = agentLifecycleSchema.parse(req.body);
    const result = await deactivateAgent({
      agentId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'AI Agent deactivated successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postArchiveAgent(req, res, next) {
  try {
    const data = agentLifecycleSchema.parse(req.body);
    const result = await archiveAgent({
      agentId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(result.statusCode || 200).json({
      message: 'AI Agent archived successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getVersions(req, res, next) {
  try {
    const result = await getAgentVersions({
      agentId: req.params.id,
      query: req.query,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postRecoverAgent(req, res, next) {
  try {
    const result = await recoverAgent({
      agentId: req.params.id,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'AI Agent recovery completed.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function postTestPreview(req, res, next) {
  try {
    const data = agentTestPreviewSchema.parse(req.body);
    const result = await runDeterministicTestPreview({
      agentId: req.params.id,
      data,
      actor: req.user,
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getAgents,
  getAgent,
  postAgent,
  patchAgent,
  postActivateAgent,
  postDeactivateAgent,
  postArchiveAgent,
  getVersions,
  postRecoverAgent,
  postTestPreview,
};
