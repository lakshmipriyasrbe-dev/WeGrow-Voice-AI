const { env } = require('../config/env');
const { connectDB, disconnectDB } = require('../config/db');
const { ROLES, PERMISSIONS, ALL_PERMISSIONS, getDefaultPermissionsForRole } = require('../config/permissions');
const { hashPassword, validatePasswordStrength } = require('./password');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');

const REPORT_PERMISSIONS = Object.freeze([
  PERMISSIONS.REPORTS_READ,
  PERMISSIONS.REPORTS_EXPORT,
]);

const STANDARD_PRE_REPORT_ADMIN_PERMISSIONS = Object.freeze(
  ALL_PERMISSIONS.filter(
    (perm) => perm !== PERMISSIONS.REPORTS_READ && perm !== PERMISSIONS.REPORTS_EXPORT
  )
);

/**
 * Idempotently adds reports:read and reports:export ONLY to standard Admin accounts
 * (those holding the full pre-report standard Admin permission set, including dashboard:read
 * and users:update), preserving restricted/custom Admins, unrelated permissions, and Staff.
 */
async function syncStandardAdminReportPermissions({ excludeIds = [] } = {}) {
  const excludedSet = new Set(excludeIds.map((id) => String(id)));
  const adminAccounts = await User.find({ role: ROLES.ADMIN });
  let updatedCount = 0;

  for (const admin of adminAccounts) {
    if (excludedSet.has(String(admin._id))) {
      continue;
    }

    const currentPerms = Array.isArray(admin.permissions) ? admin.permissions : [];
    const currentSet = new Set(currentPerms);
    const isStandardAdmin = STANDARD_PRE_REPORT_ADMIN_PERMISSIONS.every((perm) =>
      currentSet.has(perm)
    );

    if (!isStandardAdmin) {
      continue;
    }

    const missing = REPORT_PERMISSIONS.filter((perm) => !currentSet.has(perm));
    if (missing.length === 0) {
      continue;
    }

    admin.permissions = [...new Set([...currentPerms, ...missing])];
    await admin.save();
    updatedCount += 1;

    await AuditLog.create({
      actorId: admin._id,
      actorEmail: admin.email,
      actorRole: admin.role,
      action: 'ADMIN_REPORT_PERMISSIONS_SYNCED',
      resourceType: 'user',
      resourceId: String(admin._id),
      status: 'success',
      details: { addedPermissions: missing, syncScope: 'standard_admin_reports' },
    });
  }

  return { updatedCount };
}

/**
 * Ensures primary bootstrap Admin accounts (role: 'admin', createdBy: null)
 * receive newly added module permissions and standard Admin accounts receive
 * report permissions without weakening custom RBAC for restricted or Staff accounts.
 */
async function syncBootstrapAdminPermissions() {
  const bootstrapAdmins = await User.find({ role: ROLES.ADMIN, createdBy: null });
  let updatedCount = 0;
  const updatedBootstrapIds = [];

  for (const admin of bootstrapAdmins) {
    const currentPerms = Array.isArray(admin.permissions) ? admin.permissions : [];
    const currentSet = new Set(currentPerms);
    const missing = ALL_PERMISSIONS.filter((perm) => !currentSet.has(perm));
    if (missing.length > 0) {
      admin.permissions = [...new Set([...currentPerms, ...ALL_PERMISSIONS])];
      await admin.save();
      updatedCount += 1;
      updatedBootstrapIds.push(String(admin._id));

      await AuditLog.create({
        actorId: admin._id,
        actorEmail: admin.email,
        actorRole: admin.role,
        action: 'ADMIN_PERMISSIONS_SYNCED',
        resourceType: 'user',
        resourceId: String(admin._id),
        status: 'success',
        details: { addedPermissions: missing },
      });
    }
  }

  const reportSync = await syncStandardAdminReportPermissions({
    excludeIds: updatedBootstrapIds,
  });

  return {
    updatedCount: updatedCount + reportSync.updatedCount,
    bootstrapUpdatedCount: updatedCount,
    standardReportUpdatedCount: reportSync.updatedCount,
  };
}

async function seedInitialAdmin({
  name = env.INITIAL_ADMIN_NAME,
  email = env.INITIAL_ADMIN_EMAIL,
  password = env.INITIAL_ADMIN_PASSWORD,
} = {}) {
  const existingAdmin = await User.findOne({ role: ROLES.ADMIN });
  if (existingAdmin) {
    return { created: false, reason: 'admin_already_exists', email: existingAdmin.email };
  }

  if (!email || !password) {
    throw new Error('INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD must be set to seed the first Admin.');
  }

  const normalizedEmail = String(email).toLowerCase().trim();
  const pwCheck = validatePasswordStrength(password, { email: normalizedEmail });
  if (!pwCheck.valid) {
    throw new Error(`Initial Admin password policy check failed: ${pwCheck.message}`);
  }

  const passwordHash = await hashPassword(password);
  const admin = await User.create({
    name: String(name || 'WeGrow Admin').trim(),
    email: normalizedEmail,
    passwordHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  await AuditLog.create({
    actorId: admin._id,
    actorEmail: admin.email,
    actorRole: admin.role,
    action: 'INITIAL_ADMIN_CREATED',
    resourceType: 'user',
    resourceId: String(admin._id),
    status: 'success',
    details: { source: 'seed_script' },
  });

  return { created: true, email: admin.email, id: String(admin._id) };
}

if (require.main === module) {
  (async () => {
    try {
      await connectDB();
      const result = await seedInitialAdmin();
      if (result.created) {
        console.log(`Initial Admin created: ${result.email}`);
      } else {
        const syncResult = await syncBootstrapAdminPermissions();
        console.log(
          `Skipped seed: Admin already exists (${result.email}). Synced permissions on ${syncResult.updatedCount} bootstrap Admin account(s).`
        );
      }
      await disconnectDB();
      process.exit(0);
    } catch (error) {
      console.error('Admin seed failed:', error.message);
      await disconnectDB();
      process.exit(1);
    }
  })();
}

module.exports = {
  seedInitialAdmin,
  syncBootstrapAdminPermissions,
  syncStandardAdminReportPermissions,
  STANDARD_PRE_REPORT_ADMIN_PERMISSIONS,
  REPORT_PERMISSIONS,
};
