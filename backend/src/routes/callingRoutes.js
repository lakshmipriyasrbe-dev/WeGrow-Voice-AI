const express = require('express');
const {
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
