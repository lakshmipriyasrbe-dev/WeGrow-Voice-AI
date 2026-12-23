const express = require('express');
const {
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
} = require('../controllers/callingController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { createSpeechUploadMiddleware } = require('../middleware/speechUploadMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();
const handleSpeechAudioUpload = createSpeechUploadMiddleware();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

// Static Calling & Queue Control Routes (MUST stay above parameterized /:callSessionId routes)
router.get(
  '/',
  requirePermission(PERMISSIONS.CALLS_READ),
  getCalls
);

router.post(
  '/queue/enqueue',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postQueueEnqueue
);

router.post(
  '/queue/dispatch-next',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postQueueDispatchNext
);

// Stage 2B-D Bounded Manual Recovery Run (Admin + calls:dispatch)
router.post(
  '/recovery/run',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postCallingRecoveryRun
);

// Stage 2C Contract Stale Recovery Endpoint (Admin + calls:dispatch)
router.post(
  '/recover-stale',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postCallingRecoverStale
);

// Parameterized CallSession History, Control & Follow-Up Routes
router.get(
  '/:callSessionId',
  requirePermission(PERMISSIONS.CALLS_READ),
  getCallDetail
);

router.post(
  '/:callSessionId/cancel',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postCallSessionCancel
);

router.patch(
  '/:callSessionId/followup',
  requirePermission(PERMISSIONS.FOLLOWUPS_UPDATE),
  patchCallFollowUp
);

// Simulated Conversation Turn Processing (Admin only with calls:dispatch)
router.post(
  '/:callSessionId/turns',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  postCallSessionTurn
);

// Simulated Speech Turn Processing (Admin only with calls:dispatch + bounded memory audio upload)
router.post(
  '/:callSessionId/speech-turns',
  requireRole(ROLES.ADMIN),
  requirePermission(PERMISSIONS.CALLS_DISPATCH),
  handleSpeechAudioUpload,
  postCallSessionSpeechTurn
);

// Ordered Turn History Read (Admin or assigned Staff with calls:read)
router.get(
  '/:callSessionId/turns',
  requirePermission(PERMISSIONS.CALLS_READ),
  getCallSessionTurns
);

module.exports = router;
