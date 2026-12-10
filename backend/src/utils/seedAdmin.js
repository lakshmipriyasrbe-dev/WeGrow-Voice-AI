const { env } = require('../config/env');
const { connectDB, disconnectDB } = require('../config/db');
const { ROLES, getDefaultPermissionsForRole } = require('../config/permissions');
const { hashPassword, validatePasswordStrength } = require('./password');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');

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
        console.log(`Skipped seed: Admin already exists (${result.email}).`);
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

module.exports = { seedInitialAdmin };
