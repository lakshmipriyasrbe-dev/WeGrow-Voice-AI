const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { env: envConfig } = require('../src/config/env');
const { createApp } = require('../src/app');
const {
  PERMISSIONS,
  ALL_PERMISSIONS,
  STAFF_ASSIGNABLE_PERMISSIONS,
  ROLES,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
const {
  CALLING_COMPLIANCE_ERRORS,
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
} = require('../src/utils/callingCompliance');
const {
  signInternalRequest,
  verifyInternalSignature,
  getValidInternalSecrets,
  validateInternalSecret,
  isPlaceholderInternalSecret,
  computeBodySha256Hex,
  computeCanonicalSigningString,
} = require('../src/utils/internalServiceAuth');
const InternalAuthNonce = require('../src/models/InternalAuthNonce');
const ProviderWebhookEvent = require('../src/models/ProviderWebhookEvent');
const {
  WEBHOOK_PROCESSING_STATUSES,
  DEFAULT_WEBHOOK_RETENTION_MS,
  computeCanonicalWebhookPayloadHash,
} = ProviderWebhookEvent;
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');
const CallQueue = require('../src/models/CallQueue');
const Campaign = require('../src/models/Campaign');

const CURRENT_INTERNAL_SECRET = 'stage1a_current_internal_hmac_secret_min_32_bytes_2026';
const PREVIOUS_INTERNAL_SECRET = 'stage1a_previous_internal_hmac_secret_min_32_bytes_2025';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function startIsolatedMongod() {
  const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
  const port = await getFreePort();
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wegrow-stage1a-rs-'));
  const args = [
    '--replSet',
    'rsStage1aTest',
    '--port',
    String(port),
    '--bind_ip',
    '127.0.0.1',
    '--dbpath',
    dbPath,
    '--oplogSize',
    '50',
  ];

  const proc = spawn(mongodPath, args, { stdio: 'ignore' });
  const directUri = `mongodb://127.0.0.1:${port}/wegrow_voice_ai_test?directConnection=true`;

  try {
    const start = Date.now();
    while (Date.now() - start < 20000) {
      try {
        await mongoose.connect(directUri, { serverSelectionTimeoutMS: 500 });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    const admin = mongoose.connection.db.admin();
    await admin.command({
      replSetInitiate: {
        _id: 'rsStage1aTest',
        members: [{ _id: 0, host: `127.0.0.1:${port}` }],
      },
    });

    let ready = false;
    while (Date.now() - start < 25000) {
      try {
        const hello = await admin.command({ hello: 1 });
        if (hello && hello.isWritablePrimary === true) {
          ready = true;
          break;
        }
      } catch {
        // Wait for PRIMARY election
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    if (!ready) {
      await mongoose.disconnect();
      throw new Error('Isolated replica-set mongod did not become PRIMARY in time.');
    }

    return { proc, dbPath, directUri };
  } catch (err) {
    try {
      await mongoose.disconnect();
    } catch {
      // Ignore disconnect cleanup error
    }
    if (proc && proc.exitCode === null) proc.kill('SIGKILL');
    fs.rmSync(dbPath, { recursive: true, force: true });
    throw err;
  }
}

async function stopIsolatedMongod(instance) {
  if (!instance) return;
  try {
    await mongoose.disconnect();
  } catch {
    // Ignore disconnect cleanup error
  }
  if (instance.proc && instance.proc.exitCode === null) {
    instance.proc.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => instance.proc.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (instance.proc.exitCode === null) {
      instance.proc.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  if (instance.dbPath) {
    try {
      fs.rmSync(instance.dbPath, { recursive: true, force: true });
    } catch {
      // Windows file handle release delay is harmless in temp dir
    }
  }
}

function buildValidCampaignDoc(createdBy) {
  return {
    name: 'Admissions Spring Batch',
    description: 'Outbound follow-up campaign',
    objective: 'Contact spring intake applicants for admissions counselling',
    language: 'en',
    status: 'draft',
    startDate: new Date('2026-05-01T00:00:00.000Z'),
    endDate: new Date('2026-06-01T00:00:00.000Z'),
    callingWindow: {
      startTime: '09:30',
      endTime: '19:30',
      timezone: 'Asia/Kolkata',
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
    },
    targetFilters: {
      leadStatuses: ['new'],
      interestedCourses: [],
      sources: [],
    },
    createdBy,
  };
}

function buildComplianceFields(oidFn) {
  return {
    linkedKnowledgeVersions: [
      {
        knowledgeBaseId: oidFn(),
        seriesId: oidFn(),
        version: 1,
        type: 'faq',
        language: 'en',
        status: 'approved',
        approvedAt: new Date('2026-04-01T00:00:00.000Z'),
      },
    ],
    consentSnapshot: {
      consentStatus: 'granted',
      consentSource: 'web_lead_form',
      consentEvidenceRef: 'consent_stage1a_ref_001',
      consentRecordedAt: new Date('2026-04-01T00:00:00.000Z'),
    },
    eligibilityDecision: {
      decision: 'allowed',
      checkedAt: new Date(),
      isCampaignEligible: true,
      hasVerifiedCallingConsent: true,
      preQueueCheckPassed: true,
      preDispatchCheckPassed: true,
      scheduleTimezone: 'Asia/Kolkata',
      campaignStartDateKey: '2026-05-01',
      campaignEndDateKey: '2026-06-01',
      reasonCodes: [],
      decisionHash: 'c'.repeat(64),
    },
  };
}

function buildValidCallSessionDoc({
  callQueueId,
  campaignId,
  leadId,
  campaignLeadId,
  agentId,
  createdBy,
  oidFn,
  overrides = {},
}) {
  const compliance = buildComplianceFields(oidFn);
  const nonce = `${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  return {
    callQueueId: callQueueId || oidFn(),
    campaignId,
    leadId,
    campaignLeadId,
    agentId,
    agentVersionId: oidFn(),
    agentVersion: 1,
    agentSnapshotHash: 'a'.repeat(64),
    ...compliance,
    dispatchIdempotencyKey: `dispatch_key_${nonce}`,
    operationId: `op_${nonce}`,
    fenceToken: 1,
    attemptNumber: 1,
    direction: 'outbound',
    executionMode: 'compliance_dry_run',
    isSimulated: true,
    status: 'prepared',
    providerCallId: '',
    maskedMobile: '+91XXXXXX3210',
    dialedMobileHash: 'd'.repeat(64),
    dispatchedBy: createdBy,
    createdBy,
    ...overrides,
  };
}

test('Module 7 Stage 1A: permissions, models, indexes, canonical hashing, transactions, and raw-body internal HMAC auth', async (t) => {
  const mongoInstance = await startIsolatedMongod();
  const prevSecretEnv = process.env.INTERNAL_SERVICE_SECRET;
  const prevPreviousSecretEnv = process.env.INTERNAL_SERVICE_PREVIOUS_SECRET;
  const prevMaxSkewEnv = process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS;
  const prevEnvObjSecret = envConfig.INTERNAL_SERVICE_SECRET;
  const prevEnvObjPrevious = envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET;

  t.after(async () => {
    process.env.INTERNAL_SERVICE_SECRET = prevSecretEnv ?? '';
    process.env.INTERNAL_SERVICE_PREVIOUS_SECRET = prevPreviousSecretEnv ?? '';
    if (prevMaxSkewEnv === undefined) delete process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS;
    else process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS = prevMaxSkewEnv;
    envConfig.INTERNAL_SERVICE_SECRET = prevEnvObjSecret;
    envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET = prevEnvObjPrevious;
    await stopIsolatedMongod(mongoInstance);
  });

  await Promise.all([
    InternalAuthNonce.syncIndexes(),
    ProviderWebhookEvent.syncIndexes(),
    CallSession.syncIndexes(),
    CallAttempt.syncIndexes(),
    CallQueue.syncIndexes(),
    Campaign.syncIndexes(),
  ]);

  await t.test('1. Master safety flags stay disabled and RBAC permissions are Admin-only', () => {
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    assert.equal(PERMISSIONS.REPORTS_READ, 'reports:read');
    assert.equal(PERMISSIONS.REPORTS_EXPORT, 'reports:export');

    assert.equal(ALL_PERMISSIONS.includes('reports:read'), true);
    assert.equal(ALL_PERMISSIONS.includes('reports:export'), true);

    assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes('reports:read'), false);
    assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes('reports:export'), false);

    const adminPerms = getDefaultPermissionsForRole(ROLES.ADMIN);
    const staffPerms = getDefaultPermissionsForRole(ROLES.STAFF);
    assert.equal(adminPerms.includes('reports:read'), true);
    assert.equal(adminPerms.includes('reports:export'), true);
    assert.equal(staffPerms.includes('reports:read'), false);
    assert.equal(staffPerms.includes('reports:export'), false);
    assert.deepEqual(staffPerms, STAFF_ASSIGNABLE_PERMISSIONS);

    const expectedErrorCodes = [
      'MISSING_INTERNAL_SIGNATURE',
      'INVALID_INTERNAL_TIMESTAMP',
      'INVALID_INTERNAL_NONCE',
      'INVALID_INTERNAL_SIGNATURE',
      'EXPIRED_INTERNAL_TIMESTAMP',
      'REPLAYED_INTERNAL_NONCE',
      'WEBHOOK_PAYLOAD_CONFLICT',
      'UNKNOWN_PROVIDER_CALL',
      'PROVIDER_SESSION_LOST_ON_RESTART',
      'UNCERTAIN_DISPATCH_PYTHON_RESTART',
    ];
    for (const code of expectedErrorCodes) {
      assert.equal(CALLING_COMPLIANCE_ERRORS[code], code);
    }
  });

  await t.test('2. InternalAuthNonce enforces unique {scope, nonce}, TTL index, and atomic concurrency protection', async () => {
    const indexes = await InternalAuthNonce.collection.indexes();
    const uniqueScopeNonceIdx = indexes.find(
      (idx) => idx.unique === true && idx.key && idx.key.scope === 1 && idx.key.nonce === 1
    );
    assert.ok(uniqueScopeNonceIdx, 'Expected unique { scope: 1, nonce: 1 } index');

    const ttlIdx = indexes.find(
      (idx) => idx.key && idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0
    );
    assert.ok(ttlIdx, 'Expected TTL index on expiresAt with expireAfterSeconds=0');

    const first = await InternalAuthNonce.consumeInternalNonce({
      scope: 'internal_callback',
      nonce: 'nonce_stage1a_unique_0001',
      ttlSeconds: 120,
    });
    assert.equal(first.accepted, true);

    const replay = await InternalAuthNonce.consumeInternalNonce({
      scope: 'internal_callback',
      nonce: 'nonce_stage1a_unique_0001',
      ttlSeconds: 120,
    });
    assert.equal(replay.accepted, false);
    assert.equal(replay.code, 'REPLAYED_INTERNAL_NONCE');

    const otherScope = await InternalAuthNonce.consumeInternalNonce({
      scope: 'other_internal_scope',
      nonce: 'nonce_stage1a_unique_0001',
      ttlSeconds: 120,
    });
    assert.equal(otherScope.accepted, true);

    const raceResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        InternalAuthNonce.consumeInternalNonce({
          scope: 'internal_callback',
          nonce: 'nonce_stage1a_concurrent_0002',
          ttlSeconds: 120,
        })
      )
    );
    const acceptedCount = raceResults.filter((r) => r.accepted === true).length;
    const replayedCount = raceResults.filter(
      (r) => r.accepted === false && r.code === 'REPLAYED_INTERNAL_NONCE'
    ).length;
    assert.equal(acceptedCount, 1);
    assert.equal(replayedCount, 9);

    const shortNonce = await InternalAuthNonce.consumeInternalNonce({
      scope: 'internal_callback',
      nonce: 'short',
      ttlSeconds: 120,
    });
    assert.equal(shortNonce.accepted, false);
    assert.equal(shortNonce.code, 'INVALID_INTERNAL_NONCE');

    await assert.rejects(
      () =>
        InternalAuthNonce.create({
          scope: 'internal_callback',
          nonce: 'nonce_stage1a_unique_0001',
          expiresAt: new Date(Date.now() + 60000),
        }),
      (err) => err && err.code === 11000
    );
  });

  await t.test('3. ProviderWebhookEvent validates indexes, canonical payload hashing, and replica-set 11000 abort recovery', async () => {
    const indexes = await ProviderWebhookEvent.collection.indexes();
    const uniqEventIdx = indexes.find(
      (idx) => idx.unique === true && idx.key && idx.key.providerName === 1 && idx.key.providerEventId === 1
    );
    assert.ok(uniqEventIdx, 'Expected unique { providerName: 1, providerEventId: 1 } index');

    const seqIdx = indexes.find(
      (idx) => idx.key && idx.key.callSessionId === 1 && idx.key.sequenceNumber === 1
    );
    assert.ok(seqIdx, 'Expected { callSessionId: 1, sequenceNumber: 1 } index');

    const ttlIdx = indexes.find(
      (idx) => idx.key && idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0
    );
    assert.ok(ttlIdx, 'Expected 30-day TTL index on expiresAt with expireAfterSeconds=0');
    assert.equal(DEFAULT_WEBHOOK_RETENTION_MS, 30 * 24 * 60 * 60 * 1000);
    assert.deepEqual(WEBHOOK_PROCESSING_STATUSES, [
      'processed',
      'ignored_duplicate',
      'ignored_out_of_order',
    ]);

    const payloadA = {
      eventId: 'evt_001',
      eventTimestamp: '2026-12-21T10:00:00Z',
      nested: { b: 2, a: [true, { y: '2', x: '1' }] },
      providerCallId: 'sim_call_123',
    };
    const payloadB = {
      providerCallId: 'sim_call_123',
      nested: { a: [true, { x: '1', y: '2' }], b: 2 },
      eventTimestamp: '2026-12-21T15:30:00+05:30',
      eventId: 'evt_001',
    };
    const payloadModified = {
      ...payloadB,
      providerCallId: 'sim_call_999',
    };
    const hashA = computeCanonicalWebhookPayloadHash(payloadA);
    const hashB = computeCanonicalWebhookPayloadHash(payloadB);
    const hashModified = computeCanonicalWebhookPayloadHash(payloadModified);
    assert.match(hashA, /^[a-f0-9]{64}$/);
    assert.equal(hashA, hashB);
    assert.notEqual(hashA, hashModified);

    const oid = () => new mongoose.Types.ObjectId();
    const campaign = await Campaign.create(buildValidCampaignDoc(oid()));
    const sessionDoc = await CallSession.create(
      buildValidCallSessionDoc({
        campaignId: campaign._id,
        leadId: oid(),
        campaignLeadId: oid(),
        agentId: oid(),
        createdBy: oid(),
        oidFn: oid,
        overrides: {
          telephonyProvider: 'simulated',
          telephonyState: 'initiated',
          providerCallId: 'sim_call_tx_test_1',
          lastWebhookSequence: 0,
        },
      })
    );

    await assert.rejects(
      () =>
        ProviderWebhookEvent.create({
          providerName: 'simulated',
          providerEventId: 'evt_unverified',
          providerCallId: 'sim_call_tx_test_1',
          callSessionId: sessionDoc._id,
          eventType: 'call.ringing',
          telephonyState: 'ringing',
          sequenceNumber: 1,
          eventTimestamp: new Date(),
          payloadHash: hashA,
          signatureVerified: false,
        }),
      /signatureVerified/i
    );

    // First delivery succeeds in transaction
    const tx1 = await mongoose.startSession();
    try {
      await tx1.withTransaction(async () => {
        await ProviderWebhookEvent.create(
          [
            {
              providerName: 'simulated',
              providerEventId: 'evt_tx_dup_001',
              providerCallId: 'sim_call_tx_test_1',
              callSessionId: sessionDoc._id,
              eventType: 'call.ringing',
              telephonyState: 'ringing',
              sequenceNumber: 1,
              eventTimestamp: new Date(),
              payloadHash: hashA,
              signatureVerified: true,
              processingStatus: 'processed',
              correlationId: 'corr-1',
            },
          ],
          { session: tx1 }
        );
        await CallSession.updateOne(
          { _id: sessionDoc._id },
          { $set: { lastWebhookSequence: 1, telephonyState: 'ringing' } },
          { session: tx1 }
        );
      });
    } finally {
      await tx1.endSession();
    }

    // Duplicate delivery inside transaction triggers 11000, aborts tx rollback, and allows safe out-of-tx lookup
    async function simulateDuplicateDelivery(incomingHash) {
      const tx = await mongoose.startSession();
      try {
        await tx.withTransaction(async () => {
          await CallSession.updateOne(
            { _id: sessionDoc._id },
            { $set: { lastWebhookSequence: 99, telephonyState: 'completed' } },
            { session: tx }
          );
          await ProviderWebhookEvent.create(
            [
              {
                providerName: 'simulated',
                providerEventId: 'evt_tx_dup_001',
                providerCallId: 'sim_call_tx_test_1',
                callSessionId: sessionDoc._id,
                eventType: 'call.ringing',
                telephonyState: 'ringing',
                sequenceNumber: 2,
                eventTimestamp: new Date(),
                payloadHash: incomingHash,
                signatureVerified: true,
                processingStatus: 'processed',
              },
            ],
            { session: tx }
          );
        });
        return { outcome: 'unexpected_commit' };
      } catch (err) {
        if (err && err.code === 11000) {
          const existing = await ProviderWebhookEvent.findOne({
            providerName: 'simulated',
            providerEventId: 'evt_tx_dup_001',
          }).lean();
          assert.ok(existing);
          if (existing.payloadHash === incomingHash) {
            return { outcome: 'idempotent_replay', existingEventId: existing.providerEventId };
          }
          return { outcome: 'conflict', code: CALLING_COMPLIANCE_ERRORS.WEBHOOK_PAYLOAD_CONFLICT };
        }
        throw err;
      } finally {
        await tx.endSession();
      }
    }

    const replayResult = await simulateDuplicateDelivery(hashB);
    assert.deepEqual(replayResult, { outcome: 'idempotent_replay', existingEventId: 'evt_tx_dup_001' });

    const conflictResult = await simulateDuplicateDelivery(hashModified);
    assert.deepEqual(conflictResult, { outcome: 'conflict', code: 'WEBHOOK_PAYLOAD_CONFLICT' });

    const persistedSession = await CallSession.findById(sessionDoc._id).lean();
    assert.equal(persistedSession.lastWebhookSequence, 1);
    assert.equal(persistedSession.telephonyState, 'ringing');
  });

  await t.test('4. CallSession, CallAttempt, CallQueue, and Campaign preserve Modules 1-6 compatibility and add Stage 1A fields cleanly', async () => {
    const expectedTelephonyStates = [
      'not_applicable',
      'initiating',
      'initiated',
      'ringing',
      'answered',
      'in_progress',
      'handover',
      'opted_out',
      'completed',
      'busy',
      'no_answer',
      'rejected',
      'failed',
      'cancelled',
      'interrupted',
    ];
    assert.deepEqual(CallSession.TELEPHONY_STATES, expectedTelephonyStates);
    assert.deepEqual(CallSession.FOLLOW_UP_STATUSES, ['pending', 'scheduled', 'completed', 'not_required']);

    assert.equal(CallAttempt.CALL_ATTEMPT_STATUSES.includes('blocked'), true);
    assert.equal(CallAttempt.CALL_ATTEMPT_STATUSES.includes('simulated_completed'), true);
    assert.equal(CallAttempt.CALL_ATTEMPT_STATUSES.includes('answered'), true);
    assert.equal(CallAttempt.CALL_ATTEMPT_STATUSES.includes('interrupted'), true);

    const sessionIndexes = await CallSession.collection.indexes();
    const providerCallIdx = sessionIndexes.find(
      (idx) => idx.sparse === true && idx.key && idx.key.providerCallId === 1
    );
    assert.ok(providerCallIdx, 'Expected sparse { providerCallId: 1 } index on CallSession');

    const oid = () => new mongoose.Types.ObjectId();
    const agentId = oid();
    const campaign = await Campaign.create({
      ...buildValidCampaignDoc(oid()),
      defaultAgentId: agentId,
      callingPolicy: {
        maxAttemptsPerCampaignLead: 3,
        minAttemptCooldownMinutes: 45,
      },
    });
    assert.equal(String(campaign.defaultAgentId), String(agentId));
    assert.equal(campaign.callingPolicy.maxAttemptsPerCampaignLead, 3);
    assert.equal(campaign.callingPolicy.minAttemptCooldownMinutes, 45);

    const legacyCampaign = await Campaign.create(buildValidCampaignDoc(oid()));
    assert.equal(legacyCampaign.defaultAgentId, null);
    assert.equal(legacyCampaign.callingPolicy.maxAttemptsPerCampaignLead, null);
    assert.equal(legacyCampaign.callingPolicy.minAttemptCooldownMinutes, null);

    await assert.rejects(
      () =>
        Campaign.create({
          ...buildValidCampaignDoc(oid()),
          callingPolicy: { maxAttemptsPerCampaignLead: 9, minAttemptCooldownMinutes: 60 },
        }),
      /maxAttemptsPerCampaignLead/i
    );

    const compliance = buildComplianceFields(oid);
    const queueItem = await CallQueue.create({
      campaignId: campaign._id,
      leadId: oid(),
      campaignLeadId: oid(),
      agentId,
      agentVersionId: oid(),
      agentVersion: 1,
      agentSnapshotHash: 'a'.repeat(64),
      ...compliance,
      maskedMobile: '+91XXXXXX3210',
      mobileHash: 'd'.repeat(64),
      idempotencyKey: `queue_key_${Date.now()}_1`,
      requestPayloadHash: 'e'.repeat(64),
      status: 'cancelled',
      terminalReason: 'Campaign paused by operator',
      createdBy: oid(),
    });
    assert.equal(queueItem.terminalReason, 'Campaign paused by operator');

    // CallSessions with empty providerCallId work cleanly with sparse index + PII redaction on followUpNotes
    const s1 = await CallSession.create(
      buildValidCallSessionDoc({
        callQueueId: queueItem._id,
        campaignId: campaign._id,
        leadId: oid(),
        campaignLeadId: oid(),
        agentId,
        createdBy: oid(),
        oidFn: oid,
        overrides: {
          attemptNumber: 1,
          followUpStatus: 'scheduled',
          followUpNotes: 'Call back parent at +91 9876543210 or parent@example.com regarding fee.',
          followUpUpdatedBy: oid(),
          followUpUpdatedAt: new Date(),
        },
      })
    );
    const s2 = await CallSession.create(
      buildValidCallSessionDoc({
        callQueueId: oid(),
        campaignId: campaign._id,
        leadId: oid(),
        campaignLeadId: oid(),
        agentId,
        createdBy: oid(),
        oidFn: oid,
        overrides: {
          attemptNumber: 2,
          status: 'completed',
        },
      })
    );
    assert.equal(s1.telephonyState, 'not_applicable');
    assert.equal(s2.followUpStatus, 'pending');
    assert.equal(s1.followUpNotes.includes('9876543210'), false);
    assert.equal(s1.followUpNotes.includes('parent@example.com'), false);

    const legacyAttempt = await CallAttempt.create({
      callQueueId: queueItem._id,
      campaignId: campaign._id,
      leadId: oid(),
      campaignLeadId: oid(),
      callSessionId: s1._id,
      agentId,
      agentVersionId: oid(),
      agentVersion: 1,
      ...compliance,
      attemptNumber: 1,
      attemptIdempotencyKey: `attempt_key_${Date.now()}_1`,
      operationId: `attempt_op_${Date.now()}_1`,
      fenceToken: 1,
      status: 'simulated_completed',
      adapterMode: 'simulated_fastapi',
      maskedMobile: '+91XXXXXX3210',
      dialedMobileHash: 'd'.repeat(64),
      startedAt: new Date(),
      endedAt: new Date(),
      providerName: 'simulated',
      providerHangupCode: 'NORMAL_CLEARING',
      durationSeconds: 42,
      createdBy: oid(),
    });
    assert.equal(legacyAttempt.status, 'simulated_completed');
    assert.equal(legacyAttempt.durationSeconds, 42);
  });

  await t.test('5. Raw-body HMAC verification, secret rotation, replay checks, fail-closed 503, and JSON routes compatibility', async () => {
    const legitimateProdSecret = 'vK8$mP2xQ9!zR4wL7@nB3#cT6^yH1*dF5_gJ0+sA';
    assert.equal(validateInternalSecret(legitimateProdSecret), legitimateProdSecret);
    assert.equal(isPlaceholderInternalSecret(legitimateProdSecret), false);

    assert.deepEqual(
      getValidInternalSecrets({
        secret: CURRENT_INTERNAL_SECRET,
        previousSecret: PREVIOUS_INTERNAL_SECRET,
      }),
      [CURRENT_INTERNAL_SECRET, PREVIOUS_INTERNAL_SECRET]
    );

    const invalidSecretCases = [
      '',
      undefined,
      'short-secret',
      'change_this_to_a_shared_internal_secret',
      'change_me_internal_service_secret_min_32_bytes',
      'CHANGE_ME_INTERNAL_SECRET_MIN_32_CHARS_2026',
      'change-this-dev-internal-secret-min-32-chars',
      'replace_with_a_strong_shared_secret',
      'placeholder_internal_auth_secret_min_32_chars',
      'a'.repeat(36),
    ];
    for (const candidate of invalidSecretCases) {
      assert.throws(
        () => validateInternalSecret(candidate),
        (err) => err && err.code === 'INTERNAL_AUTH_NOT_CONFIGURED' && err.statusCode === 503
      );
      assert.throws(
        () => getValidInternalSecrets({ secret: candidate, previousSecret: '' }),
        (err) => err && err.code === 'INTERNAL_AUTH_NOT_CONFIGURED' && err.statusCode === 503
      );
    }

    // Invalid/placeholder previousSecret must never be accepted as a valid rotation key
    assert.deepEqual(
      getValidInternalSecrets({
        secret: CURRENT_INTERNAL_SECRET,
        previousSecret: 'change_me_old_internal_secret_min_32_bytes',
      }),
      [CURRENT_INTERNAL_SECRET]
    );
    assert.deepEqual(
      getValidInternalSecrets({
        secret: CURRENT_INTERNAL_SECRET,
        previousSecret: 'replace_with_a_strong_shared_secret',
      }),
      [CURRENT_INTERNAL_SECRET]
    );
    assert.throws(
      () =>
        getValidInternalSecrets({
          secret: 'change_me_current_internal_secret_min_32_bytes',
          previousSecret: 'change_this_to_a_shared_internal_secret',
        }),
      (err) => err && err.code === 'INTERNAL_AUTH_NOT_CONFIGURED' && err.statusCode === 503
    );

    const placeholderAttackerSecret = 'change_me_old_internal_secret_min_32_bytes';
    const placeholderTs = String(Math.floor(Date.now() / 1000));
    const placeholderNonce = 'attacker_placeholder_nonce_01';
    const placeholderCanonical = computeCanonicalSigningString({
      method: 'POST',
      path: '/api/internal/verify',
      timestamp: placeholderTs,
      nonce: placeholderNonce,
      bodySha256Hex: computeBodySha256Hex('{"hello":1}'),
    });
    const placeholderSig = crypto
      .createHmac('sha256', placeholderAttackerSecret)
      .update(placeholderCanonical, 'utf8')
      .digest('hex');
    const rejectedPlaceholderPrev = verifyInternalSignature({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: '{"hello":1}',
      headers: {
        'x-internal-timestamp': placeholderTs,
        'x-internal-nonce': placeholderNonce,
        'x-internal-signature': placeholderSig,
      },
      secret: CURRENT_INTERNAL_SECRET,
      previousSecret: placeholderAttackerSecret,
    });
    assert.equal(rejectedPlaceholderPrev.valid, false);
    assert.equal(rejectedPlaceholderPrev.code, 'INVALID_INTERNAL_SIGNATURE');

    const preFormattedRaw = '{\n  "z": 1,\n  "a": "hello   world",\n  "nested": { "k": true }\n}';
    const signedCurrent = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: preFormattedRaw,
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'unit_raw_body_nonce_0001',
    });
    const directCheck = verifyInternalSignature({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: preFormattedRaw,
      headers: signedCurrent.headers,
      secret: CURRENT_INTERNAL_SECRET,
    });
    assert.equal(directCheck.valid, true);

    process.env.INTERNAL_SERVICE_SECRET = CURRENT_INTERNAL_SECRET;
    process.env.INTERNAL_SERVICE_PREVIOUS_SECRET = PREVIOUS_INTERNAL_SECRET;
    process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS = '60';
    envConfig.INTERNAL_SERVICE_SECRET = CURRENT_INTERNAL_SECRET;
    envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET = PREVIOUS_INTERNAL_SECRET;

    const app = createApp();

    // Non-canonical whitespace JSON body signed with CURRENT secret
    const okSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: preFormattedRaw,
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_verify_nonce_0001',
    });
    const okRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set(okSigned.headers)
      .send(preFormattedRaw);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.authenticated, true);
    assert.equal(okRes.body.scope, 'internal_callback');
    assert.equal(okRes.body.rawBodySha256, computeBodySha256Hex(preFormattedRaw));

    // Exact replay rejected with 401 REPLAYED_INTERNAL_NONCE
    const replayRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set(okSigned.headers)
      .send(preFormattedRaw);
    assert.equal(replayRes.status, 401);
    assert.equal(replayRes.body.code, 'REPLAYED_INTERNAL_NONCE');

    // Concurrent HTTP replay race with same nonce -> 1x 200, 4x 401
    const raceSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: '{"race":true}',
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_concurrent_nonce_0002',
    });
    const httpRaceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/internal/verify')
          .set('Content-Type', 'application/json')
          .set(raceSigned.headers)
          .send('{"race":true}')
      )
    );
    assert.equal(httpRaceResponses.filter((r) => r.status === 200).length, 1);
    assert.equal(
      httpRaceResponses.filter((r) => r.status === 401 && r.body.code === 'REPLAYED_INTERNAL_NONCE').length,
      4
    );

    // Previous secret rotation accepted
    const rotatedSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: '{"rotated":true}',
      secret: PREVIOUS_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_rotated_nonce_0003',
    });
    const rotatedRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set(rotatedSigned.headers)
      .send('{"rotated":true}');
    assert.equal(rotatedRes.status, 200);
    assert.equal(rotatedRes.body.authenticated, true);

    // Tampered body fails signature check
    const tamperedSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: '{"amount":100}',
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_tampered_nonce_0004',
    });
    const tamperedRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set(tamperedSigned.headers)
      .send('{"amount":999}');
    assert.equal(tamperedRes.status, 401);
    assert.equal(tamperedRes.body.code, 'INVALID_INTERNAL_SIGNATURE');

    // Missing headers
    const missingRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .send('{"hello":1}');
    assert.equal(missingRes.status, 401);
    assert.equal(missingRes.body.code, 'MISSING_INTERNAL_SIGNATURE');

    // Expired timestamp
    const expiredSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/verify',
      rawBody: '{"expired":true}',
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 300,
      nonce: 'http_expired_nonce_0005',
    });
    const expiredRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set(expiredSigned.headers)
      .send('{"expired":true}');
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.body.code, 'EXPIRED_INTERNAL_TIMESTAMP');

    // Invalid short nonce sent over HTTP
    const badNonceRes = await request(app)
      .post('/api/internal/verify')
      .set('Content-Type', 'application/json')
      .set({
        'x-internal-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-internal-nonce': 'short',
        'x-internal-signature': 'a'.repeat(64),
      })
      .send('{"badNonce":true}');
    assert.equal(badNonceRes.status, 401);
    assert.equal(badNonceRes.body.code, 'INVALID_INTERNAL_NONCE');

    // Disallowed Origin blocked at 403
    const originRes = await request(app)
      .post('/api/internal/verify')
      .set('Origin', 'https://evil.example.com')
      .set('Content-Type', 'application/json')
      .set(okSigned.headers)
      .send(preFormattedRaw);
    assert.equal(originRes.status, 403);

    // GET /api/internal/health requires valid HMAC auth
    const healthUnauth = await request(app).get('/api/internal/health');
    assert.equal(healthUnauth.status, 401);

    const healthSigned = signInternalRequest({
      method: 'GET',
      path: '/api/internal/health',
      rawBody: '',
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_health_nonce_0006',
    });
    const healthAuth = await request(app).get('/api/internal/health').set(healthSigned.headers);
    assert.equal(healthAuth.status, 200);
    assert.equal(healthAuth.body.status, 'ok');
    assert.equal(healthAuth.body.authenticated, true);

    // Stage 2A route POST /api/internal/call-events: unauthenticated -> 401, invalid body after auth -> 400 VALIDATION_ERROR
    const callEvtUnauth = await request(app).post('/api/internal/call-events').send({ event: 'ringing' });
    assert.equal(callEvtUnauth.status, 401);

    const callEvtSigned = signInternalRequest({
      method: 'POST',
      path: '/api/internal/call-events',
      rawBody: '{"event":"ringing"}',
      secret: CURRENT_INTERNAL_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'http_callevents_nonce_0007',
    });
    const callEvtAuth = await request(app)
      .post('/api/internal/call-events')
      .set('Content-Type', 'application/json')
      .set(callEvtSigned.headers)
      .send('{"event":"ringing"}');
    assert.equal(callEvtAuth.status, 400);

    // Fail-closed 503 when internal secrets are unconfigured / exact or prefixed placeholders / missing
    for (const badSecret of [
      '',
      'short-secret',
      'change_this_to_a_shared_internal_secret',
      'change_me_internal_service_secret_min_32_bytes',
    ]) {
      process.env.INTERNAL_SERVICE_SECRET = badSecret;
      process.env.INTERNAL_SERVICE_PREVIOUS_SECRET = '';
      envConfig.INTERNAL_SERVICE_SECRET = '';
      envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET = '';

      const failClosedRes = await request(app)
        .post('/api/internal/verify')
        .set('Content-Type', 'application/json')
        .send('{"hello":1}');
      assert.equal(failClosedRes.status, 503);
      assert.equal(failClosedRes.body.code, 'INTERNAL_AUTH_NOT_CONFIGURED');
    }

    // Existing standard JSON routes + CSRF remain completely unaffected
    const publicHealthRes = await request(app).get('/api/health');
    assert.equal(publicHealthRes.status, 200);

    const agent = request.agent(app);
    const csrfRes = await agent.get('/api/auth/csrf-token');
    assert.equal(csrfRes.status, 200);
    const loginRes = await agent
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .set('x-csrf-token', csrfRes.body.csrfToken)
      .send({ email: 'not-an-email', password: '' });
    assert.equal(loginRes.status, 400);
  });
});
