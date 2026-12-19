const {
  listLeadsQuerySchema,
  listUploadsQuerySchema,
  templateQuerySchema,
  columnMappingSchema,
  confirmImportSchema,
  createLeadSchema,
  updateLeadSchema,
  optOutLeadSchema,
} = require('../validators/leadValidator');
const {
  generateImportTemplate,
  previewLeadImport,
  confirmLeadImport,
  listUploadedFiles,
} = require('../services/leadImportService');
const {
  listLeads,
  getLeadById,
  createLead,
  updateLead,
  markLeadOptOut,
} = require('../services/leadService');
const { safeRemoveUploadFile } = require('../middleware/uploadMiddleware');

async function downloadTemplate(req, res, next) {
  try {
    const { format } = templateQuerySchema.parse(req.query);
    const { filename, contentType, buffer } = await generateImportTemplate({ format });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(buffer);
  } catch (err) {
    return next(err);
  }
}

async function previewImport(req, res, next) {
  try {
    let parsedMapping;
    if (req.body && req.body.columnMapping !== undefined && req.body.columnMapping !== '') {
      let rawMapping = req.body.columnMapping;
      if (typeof rawMapping === 'string') {
        try {
          rawMapping = JSON.parse(rawMapping);
        } catch (_err) {
          if (req.file && req.file.path) {
            await safeRemoveUploadFile(req.file.path).catch(() => {});
          }
          const err = new Error('columnMapping must be valid JSON.');
          err.statusCode = 400;
          throw err;
        }
      }
      parsedMapping = columnMappingSchema.parse(rawMapping);
    }

    const result = await previewLeadImport({
      file: req.file,
      columnMappingInput: parsedMapping,
      actor: req.user,
      req,
    });
    return res.status(200).json(result);
  } catch (err) {
    if (req.file && req.file.path) {
      await safeRemoveUploadFile(req.file.path).catch(() => {});
    }
    return next(err);
  }
}

async function confirmImport(req, res, next) {
  try {
    const parsed = confirmImportSchema.parse(req.body);
    const headerIdempotencyKey = req.headers['x-idempotency-key']
      ? String(req.headers['x-idempotency-key']).trim()
      : undefined;

    const result = await confirmLeadImport({
      uploadFileId: parsed.uploadFileId,
      duplicatePolicy: parsed.duplicatePolicy,
      idempotencyKey: parsed.idempotencyKey || headerIdempotencyKey,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: result.idempotentReplay
        ? 'Lead import already confirmed (idempotent replay).'
        : 'Lead import confirmed successfully.',
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getUploads(req, res, next) {
  try {
    const query = listUploadsQuerySchema.parse(req.query);
    const result = await listUploadedFiles(query);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getLeads(req, res, next) {
  try {
    const query = listLeadsQuerySchema.parse(req.query);
    const result = await listLeads(query);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function getLead(req, res, next) {
  try {
    const lead = await getLeadById(req.params.id);
    return res.status(200).json({ lead });
  } catch (err) {
    return next(err);
  }
}

async function postLead(req, res, next) {
  try {
    const parsed = createLeadSchema.parse(req.body);
    const created = await createLead({
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(201).json({
      message: 'Lead created successfully.',
      lead: created,
    });
  } catch (err) {
    return next(err);
  }
}

async function patchLead(req, res, next) {
  try {
    const parsed = updateLeadSchema.parse(req.body);
    const updated = await updateLead({
      leadId: req.params.id,
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Lead updated successfully.',
      lead: updated,
    });
  } catch (err) {
    return next(err);
  }
}

async function postLeadOptOut(req, res, next) {
  try {
    const parsed = optOutLeadSchema.parse(req.body || {});
    const updated = await markLeadOptOut({
      leadId: req.params.id,
      reason: parsed.reason,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'Lead marked as Do-Not-Call (opted out).',
      lead: updated,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  downloadTemplate,
  previewImport,
  confirmImport,
  getUploads,
  getLeads,
  getLead,
  postLead,
  patchLead,
  postLeadOptOut,
};
