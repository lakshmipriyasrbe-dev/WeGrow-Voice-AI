const { createUserSchema, updateUserSchema } = require('../validators/userValidator');
const { listUsers, createUser, updateUser } = require('../services/userService');

async function getUsers(req, res, next) {
  try {
    const result = await listUsers({
      page: req.query.page,
      limit: req.query.limit,
      role: req.query.role,
      isActive: req.query.isActive,
      search: req.query.search,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

async function postUser(req, res, next) {
  try {
    const parsed = createUserSchema.parse(req.body);
    const created = await createUser({
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(201).json({
      message: 'User created successfully.',
      user: created,
    });
  } catch (err) {
    return next(err);
  }
}

async function patchUser(req, res, next) {
  try {
    const parsed = updateUserSchema.parse(req.body);
    const updated = await updateUser({
      targetUserId: req.params.id,
      data: parsed,
      actor: req.user,
      req,
    });
    return res.status(200).json({
      message: 'User updated successfully.',
      user: updated,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getUsers,
  postUser,
  patchUser,
};
