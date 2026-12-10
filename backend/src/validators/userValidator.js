const { z } = require('zod');
const { ROLES, ALL_PERMISSIONS } = require('../config/permissions');
const { validatePasswordStrength } = require('../utils/password');

const permissionEnum = z.enum(ALL_PERMISSIONS);

const createUserSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(100),
    email: z.string().trim().email('Please provide a valid email address.').max(254),
    password: z.string(),
    role: z.enum([ROLES.ADMIN, ROLES.STAFF]).default(ROLES.STAFF),
    permissions: z.array(permissionEnum).optional(),
    isActive: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const check = validatePasswordStrength(data.password, { email: data.email });
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: check.message,
      });
    }
  });

const updateUserSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(100).optional(),
    role: z.enum([ROLES.ADMIN, ROLES.STAFF]).optional(),
    permissions: z.array(permissionEnum).optional(),
    isActive: z.boolean().optional(),
    password: z.string().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update.',
  })
  .superRefine((data, ctx) => {
    if (data.password !== undefined) {
      const check = validatePasswordStrength(data.password);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['password'],
          message: check.message,
        });
      }
    }
  });

module.exports = {
  createUserSchema,
  updateUserSchema,
};
