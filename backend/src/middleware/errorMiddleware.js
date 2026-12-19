const { ZodError } = require('zod');

function notFoundHandler(req, res) {
  return res.status(404).json({
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

function errorHandler(err, _req, res, _next) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      message: 'Validation failed.',
      errors: err.errors.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  if (err && err.name === 'CastError') {
    return res.status(400).json({ message: 'Invalid resource identifier.' });
  }

  if (err && err.code === 11000) {
    return res.status(409).json({ message: 'Duplicate record conflict.' });
  }

  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'CORS origin not allowed.' });
  }

  const statusCode = err.statusCode || 500;
  const message =
    statusCode >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error.'
      : err.message || 'Internal server error.';

  if (statusCode >= 500) {
    console.error(err);
  }

  return res.status(statusCode).json({
    message,
    ...(err && err.code && typeof err.code === 'string' ? { code: err.code } : {}),
    ...(err && err.extra && typeof err.extra === 'object' ? err.extra : {}),
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
