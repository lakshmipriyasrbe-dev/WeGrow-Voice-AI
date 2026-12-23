const Lead = require('../models/Lead');
const { normalizeIndianMobile } = require('../utils/phone');
const { recordAuditLog } = require('./auditService');
const { isWriteConflictError, runInMongoTransaction } = require('../utils/mongoTransaction');
const { redactPiiFromText } = require('../utils/callingPrivacy');
const {
  propagateLeadOptOutInTx,
  flushPendingProviderTerminations,
} = require('./callingComplianceService');

function parseOptionalDateValue(rawDate) {
  if (rawDate === undefined || rawDate === null || rawDate === '') return null;
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) {
    const err = new Error('Invalid date format provided.');
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

async function listLeads({
  page = 1,
  limit = 20,
  search,
  status,
  course,
  language,
  source,
  doNotCall,
  consentStatus,
}) {
  const filter = {};

  if (status) filter.status = status;
  if (language) filter.preferredLanguage = language;
  if (source) filter.source = source;
  if (consentStatus) filter.consentStatus = consentStatus;
  if (doNotCall === 'true') filter.doNotCall = true;
  if (doNotCall === 'false') filter.doNotCall = false;

  if (course) {
    const escapedCourse = String(course).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.course = { $regex: escapedCourse, $options: 'i' };
  }

  if (search) {
    const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { studentName: { $regex: escapedSearch, $options: 'i' } },
      { normalizedMobile: { $regex: escapedSearch, $options: 'i' } },
      { rawMobile: { $regex: escapedSearch, $options: 'i' } },
      { course: { $regex: escapedSearch, $options: 'i' } },
    ];
  }

  const [items, total] = await Promise.all([
    Lead.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Lead.countDocuments(filter),
  ]);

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

async function getLeadById(leadId) {
  const lead = await Lead.findById(leadId).lean();
  if (!lead) {
    const err = new Error('Lead not found.');
    err.statusCode = 404;
    throw err;
  }
  return lead;
}

async function createLead({ data, actor, req }) {
  const phoneResult = normalizeIndianMobile(data.mobileNumber);
  if (!phoneResult.valid) {
    const err = new Error(phoneResult.error);
    err.statusCode = 400;
    throw err;
  }

  const existing = await Lead.findOne({ normalizedMobile: phoneResult.normalized });
  if (existing) {
    const err = new Error('A lead with this mobile number already exists.');
    err.statusCode = 409;
    throw err;
  }

  const enquiryDate = parseOptionalDateValue(data.enquiryDate);
  const consentRecordedAt = parseOptionalDateValue(data.consentRecordedAt);
  const requestedConsent = data.consentStatus || 'unknown';

  if (
    requestedConsent === 'granted' &&
    (!String(data.consentSource || '').trim() || !String(data.consentEvidenceRef || '').trim())
  ) {
    const err = new Error(
      'consentSource and consentEvidenceRef are required when setting consentStatus to "granted".'
    );
    err.statusCode = 400;
    throw err;
  }

  const created = await Lead.create({
    studentName: data.studentName,
    rawMobile: phoneResult.raw,
    normalizedMobile: phoneResult.normalized,
    course: data.course || '',
    qualification: data.qualification || '',
    preferredLanguage: data.preferredLanguage || 'unknown',
    enquiryDate,
    source: 'manual',
    status: requestedConsent === 'opted_out' ? 'opted_out' : 'new',
    doNotCall: requestedConsent === 'opted_out',
    consentStatus: requestedConsent,
    consentSource: data.consentSource || '',
    consentRecordedAt:
      requestedConsent === 'granted' && !consentRecordedAt ? new Date() : consentRecordedAt,
    consentEvidenceRef: data.consentEvidenceRef || '',
    notes: data.notes || '',
    createdBy: actor._id,
    updatedBy: actor._id,
  });

  await recordAuditLog({
    req,
    actor,
    action: 'LEAD_CREATED',
    resourceType: 'lead',
    resourceId: created._id,
    status: 'success',
    details: {
      source: created.source,
      consentStatus: created.consentStatus,
    },
  });

  return created.toJSON();
}

async function updateLead({ leadId, data, actor, req, now = null, bridgeService }) {
  const hasExplicitNow = now instanceof Date;
  const txNow = hasExplicitNow ? now : new Date();
  const isTransitioningToOptOut =
    data.status === 'opted_out' || data.consentStatus === 'opted_out';

  const applyLeadPatchFields = async ({ leadDoc, session = null }) => {
    const isCurrentlyOptedOut =
      leadDoc.doNotCall ||
      leadDoc.status === 'opted_out' ||
      leadDoc.consentStatus === 'opted_out';
    if (isCurrentlyOptedOut && data.status && data.status !== 'opted_out') {
      const err = new Error('Opted-out leads are protected from reactivation.');
      err.statusCode = 400;
      throw err;
    }
    if (
      isCurrentlyOptedOut &&
      data.consentStatus &&
      data.consentStatus !== 'opted_out'
    ) {
      const err = new Error(
        'Opted-out leads cannot have consent changed back without formal opt-in.'
      );
      err.statusCode = 400;
      throw err;
    }

    if (data.mobileNumber !== undefined) {
      const phoneResult = normalizeIndianMobile(data.mobileNumber);
      if (!phoneResult.valid) {
        const err = new Error(phoneResult.error);
        err.statusCode = 400;
        throw err;
      }
      if (phoneResult.normalized !== leadDoc.normalizedMobile) {
        const dupQuery = Lead.findOne({
          _id: { $ne: leadDoc._id },
          normalizedMobile: phoneResult.normalized,
        });
        if (session) dupQuery.session(session);
        const duplicate = await dupQuery;
        if (duplicate) {
          const err = new Error('Another lead already uses this mobile number.');
          err.statusCode = 409;
          throw err;
        }
        leadDoc.rawMobile = phoneResult.raw;
        leadDoc.normalizedMobile = phoneResult.normalized;
      }
    }

    if (data.studentName !== undefined) leadDoc.studentName = data.studentName;
    if (data.course !== undefined) leadDoc.course = data.course;
    if (data.qualification !== undefined) leadDoc.qualification = data.qualification;
    if (data.preferredLanguage !== undefined) {
      leadDoc.preferredLanguage = data.preferredLanguage;
    }
    if (data.enquiryDate !== undefined) {
      leadDoc.enquiryDate = parseOptionalDateValue(data.enquiryDate);
    }
    if (data.status !== undefined) leadDoc.status = data.status;
    if (data.consentStatus !== undefined) leadDoc.consentStatus = data.consentStatus;
    if (data.consentSource !== undefined) leadDoc.consentSource = data.consentSource;
    if (data.consentRecordedAt !== undefined) {
      leadDoc.consentRecordedAt = parseOptionalDateValue(data.consentRecordedAt);
    }
    if (data.consentEvidenceRef !== undefined) {
      leadDoc.consentEvidenceRef = data.consentEvidenceRef;
    }

    if (
      leadDoc.consentStatus === 'granted' &&
      (!String(leadDoc.consentSource || '').trim() ||
        !String(leadDoc.consentEvidenceRef || '').trim())
    ) {
      const err = new Error(
        'consentSource and consentEvidenceRef are required when setting consentStatus to "granted".'
      );
      err.statusCode = 400;
      throw err;
    }
    if (data.notes !== undefined) leadDoc.notes = data.notes;
    leadDoc.updatedBy = actor._id;
    await leadDoc.save(session ? { session } : {});
    return leadDoc;
  };

  if (isTransitioningToOptOut) {
    const maxWriteConflictAttempts = 6;
    let txResult = null;
    for (let txAttempt = 1; txAttempt <= maxWriteConflictAttempts; txAttempt += 1) {
      try {
        txResult = await runInMongoTransaction(
          async (session) => {
            const lead = await Lead.findById(leadId).session(session);
            if (!lead) {
              const err = new Error('Lead not found.');
              err.statusCode = 404;
              throw err;
            }
            const savedLead = await applyLeadPatchFields({ leadDoc: lead, session });
            const propagation = await propagateLeadOptOutInTx({
              leadId: savedLead._id,
              reason:
                redactPiiFromText(data.notes || savedLead.optOutReason || 'Opted out via lead update')
                  .trim()
                  .slice(0, 300) || 'Opted out via lead update',
              source: 'lead_patch_opt_out',
              actor,
              req,
              now: txNow,
              session,
              skipLeadUpdate: true,
            });

            await recordAuditLog({
              req,
              actor,
              action: 'LEAD_UPDATED',
              resourceType: 'lead',
              resourceId: savedLead._id,
              status: 'success',
              details: {
                updatedFields: Object.keys(data),
                cancelledQueueCount: propagation.cancelledQueueCount,
                cancelledSessionCount: propagation.cancelledSessionIds.length,
              },
              session,
            });

            return {
              leadJson: savedLead.toJSON(),
              terminationTargets: propagation.terminationTargets,
            };
          },
          { requireTransaction: true }
        );
        break;
      } catch (err) {
        if (isWriteConflictError(err) && txAttempt < maxWriteConflictAttempts) {
          await new Promise((resolve) =>
            setTimeout(resolve, 15 + Math.floor(Math.random() * 35))
          );
          continue;
        }
        throw err;
      }
    }

    if (txResult?.terminationTargets?.length > 0) {
      await flushPendingProviderTerminations({
        terminationTargets: txResult.terminationTargets,
        ...(bridgeService ? { bridgeService } : {}),
        ...(hasExplicitNow ? { now: txNow } : {}),
        req,
        actor,
      });
    }

    return txResult.leadJson;
  }

  const lead = await Lead.findById(leadId);
  if (!lead) {
    const err = new Error('Lead not found.');
    err.statusCode = 404;
    throw err;
  }

  await applyLeadPatchFields({ leadDoc: lead });

  await recordAuditLog({
    req,
    actor,
    action: 'LEAD_UPDATED',
    resourceType: 'lead',
    resourceId: lead._id,
    status: 'success',
    details: {
      updatedFields: Object.keys(data),
    },
  });

  return lead.toJSON();
}

async function markLeadOptOut({
  leadId,
  reason = '',
  actor,
  req,
  now = null,
  bridgeService,
  _testHooks = null,
}) {
  const hasExplicitNow = now instanceof Date;
  const txNow = hasExplicitNow ? now : new Date();
  const maxWriteConflictAttempts = 6;
  let txResult = null;

  for (let txAttempt = 1; txAttempt <= maxWriteConflictAttempts; txAttempt += 1) {
    try {
      txResult = await runInMongoTransaction(
        async (session) => {
          const propagation = await propagateLeadOptOutInTx({
            leadId,
            reason,
            source: 'lead_opt_out',
            actor,
            req,
            now: txNow,
            session,
            _testHooks,
          });

          if (_testHooks && typeof _testHooks.beforeCommitAudit === 'function') {
            await _testHooks.beforeCommitAudit({ propagation, session });
          }

          await recordAuditLog({
            req,
            actor,
            action: 'LEAD_OPT_OUT',
            resourceType: 'lead',
            resourceId: propagation.lead._id,
            status: 'success',
            details: {
              reason: propagation.alreadyOptedOut
                ? 'already_opted_out_reconfirmed'
                : redactPiiFromText(propagation.lead.optOutReason || 'marked_do_not_call').slice(0, 300),
              cancelledQueueCount: propagation.cancelledQueueCount,
              cancelledSessionCount: propagation.cancelledSessionIds.length,
            },
            session,
          });

          return {
            leadJson: propagation.lead.toJSON(),
            terminationTargets: propagation.terminationTargets,
          };
        },
        { requireTransaction: true }
      );
      break;
    } catch (err) {
      if (isWriteConflictError(err) && txAttempt < maxWriteConflictAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, 15 + Math.floor(Math.random() * 35))
        );
        continue;
      }
      throw err;
    }
  }

  if (txResult && txResult.terminationTargets && txResult.terminationTargets.length > 0) {
    await flushPendingProviderTerminations({
      terminationTargets: txResult.terminationTargets,
      ...(bridgeService ? { bridgeService } : {}),
      ...(hasExplicitNow ? { now: txNow } : {}),
      req,
      actor,
    });
  }

  return txResult.leadJson;
}

module.exports = {
  listLeads,
  getLeadById,
  createLead,
  updateLead,
  markLeadOptOut,
};
