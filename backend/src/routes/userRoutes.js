const express = require('express');
const { getUsers, postUser, patchUser } = require('../controllers/userController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { requireRole, requirePermission } = require('../middleware/rbacMiddleware');
const { ROLES, PERMISSIONS } = require('../config/permissions');

const router = express.Router();

router.use(authenticate);
router.use(verifyAuthenticatedCsrf);

router.get('/', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.USERS_READ), getUsers);
router.post('/', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.USERS_CREATE), postUser);
router.patch('/:id', requireRole(ROLES.ADMIN), requirePermission(PERMISSIONS.USERS_UPDATE), patchUser);

module.exports = router;
