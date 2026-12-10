const User = require('../models/User');
const {
  ROLES,
  STAFF_ASSIGNABLE_PERMISSIONS,
  getDefaultPermissionsForRole,
} = require('../config/permissions');
const { hashPassword, validatePasswordStrength } = require('../utils/password');
const { recordAuditLog } = require('./auditService');

function sanitizePermissionsForRole(role, requestedPermissions) {
  if (!requestedPermissions) {
    return getDefaultPermissionsForRole(role);
  }
  const unique = [...new Set(requestedPermissions)];
  if (role === ROLES.STAFF) {
    const allowedSet = new Set(STAFF_ASSIGNABLE_PERMISSIONS);
    const disallowed = unique.filter((perm) => !allowedSet.has(perm));
    if (disallowed.length > 0) {
      const err = new Error(
        `Staff accounts cannot be granted restricted admin permissions: ${disallowed.join(', ')}`
      );
      err.statusCode = 403;
      throw err;
    }
  }
  return unique;
}

async function listUsers({ page = 1, limit = 20, role, isActive, search }) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const filter = {};

  if (role && Object.values(ROLES).includes(role)) {
    filter.role = role;
  }
  if (isActive === 'true' || isActive === true) {
    filter.isActive = true;
  } else if (isActive === 'false' || isActive === false) {
    filter.isActive = false;
  }
  if (search) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { name: { $regex: escaped, $options: 'i' } },
      { email: { $regex: escaped, $options: 'i' } },
    ];
  }

  const [items, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    User.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
}

async function createUser({ data, actor, req }) {
  if (!actor || actor.role !== ROLES.ADMIN) {
    const err = new Error('Only administrators can create user accounts.');
    err.statusCode = 403;
    throw err;
  }

  const normalizedEmail = String(data.email).toLowerCase().trim();
  const existing = await User.findOne({ email: normalizedEmail });
  if (existing) {
    const err = new Error('A user with this email already exists.');
    err.statusCode = 409;
    throw err;
  }

  const role = data.role || ROLES.STAFF;
  const permissions = sanitizePermissionsForRole(role, data.permissions);
  const passwordHash = await hashPassword(data.password);

  const created = await User.create({
    name: data.name.trim(),
    email: normalizedEmail,
    passwordHash,
    role,
    permissions,
    isActive: data.isActive !== undefined ? data.isActive : true,
    createdBy: actor._id,
  });

  await recordAuditLog({
    req,
    actor,
    action: 'USER_CREATED',
    resourceType: 'user',
    resourceId: created._id,
    status: 'success',
    details: {
      targetEmail: created.email,
      role: created.role,
      permissions: created.permissions,
    },
  });

  return created.toJSON();
}

async function updateUser({ targetUserId, data, actor, req }) {
  if (!actor || actor.role !== ROLES.ADMIN) {
    const err = new Error('Only administrators can update user accounts.');
    err.statusCode = 403;
    throw err;
  }

  const targetUser = await User.findById(targetUserId).select('+passwordHash');
  if (!targetUser) {
    const err = new Error('User not found.');
    err.statusCode = 404;
    throw err;
  }

  const isTargetLastAdminCheckNeeded =
    targetUser.role === ROLES.ADMIN &&
    ((data.role && data.role !== ROLES.ADMIN) || data.isActive === false);

  if (isTargetLastAdminCheckNeeded) {
    const otherActiveAdmins = await User.countDocuments({
      _id: { $ne: targetUser._id },
      role: ROLES.ADMIN,
      isActive: true,
    });
    if (otherActiveAdmins === 0) {
      const err = new Error('Cannot demote or deactivate the last active administrator.');
      err.statusCode = 400;
      throw err;
    }
  }

  const changedFields = [];
  let shouldInvalidateTokens = false;

  if (data.name !== undefined && data.name.trim() !== targetUser.name) {
    targetUser.name = data.name.trim();
    changedFields.push('name');
  }

  const nextRole = data.role || targetUser.role;
  if (data.role !== undefined && data.role !== targetUser.role) {
    targetUser.role = data.role;
    changedFields.push('role');
    shouldInvalidateTokens = true;
    if (data.permissions === undefined) {
      targetUser.permissions = getDefaultPermissionsForRole(nextRole);
      changedFields.push('permissions');
    }
  }

  if (data.permissions !== undefined) {
    const sanitized = sanitizePermissionsForRole(nextRole, data.permissions);
    targetUser.permissions = sanitized;
    changedFields.push('permissions');
    shouldInvalidateTokens = true;
  }

  if (data.isActive !== undefined && data.isActive !== targetUser.isActive) {
    targetUser.isActive = data.isActive;
    changedFields.push('isActive');
    shouldInvalidateTokens = true;
  }

  if (data.password !== undefined) {
    const pwCheck = validatePasswordStrength(data.password, { email: targetUser.email });
    if (!pwCheck.valid) {
      const err = new Error(pwCheck.message);
      err.statusCode = 400;
      throw err;
    }
    targetUser.passwordHash = await hashPassword(data.password);
    changedFields.push('password');
    shouldInvalidateTokens = true;
  }

  if (shouldInvalidateTokens) {
    targetUser.tokenVersion += 1;
  }

  await targetUser.save();

  await recordAuditLog({
    req,
    actor,
    action: data.isActive === false ? 'USER_DEACTIVATED' : 'USER_UPDATED',
    resourceType: 'user',
    resourceId: targetUser._id,
    status: 'success',
    details: {
      targetEmail: targetUser.email,
      changedFields,
      tokensInvalidated: shouldInvalidateTokens,
    },
  });

  return targetUser.toJSON();
}

module.exports = {
  listUsers,
  createUser,
  updateUser,
};
