const { z } = require('zod');

const loginSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  password: z.string().min(1, 'Password is required.').max(128),
});

module.exports = {
  loginSchema,
};
