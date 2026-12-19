const multer = require('multer');
const { MAX_AUDIO_BYTES } = require('../utils/audioPreflight');
const { CallingError, CALLING_COMPLIANCE_ERRORS } = require('../utils/callingCompliance');

function createSpeechUploadMiddleware({ maxBytes = MAX_AUDIO_BYTES } = {}) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxBytes,
      files: 1,
      fields: 20,
      fieldSize: 16 * 1024,
    },
  });

  return function handleSpeechAudioUpload(req, res, next) {
    upload.single('audio')(req, res, (err) => {
      if (!err) {
        return next();
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(
            new CallingError(`Audio payload exceeds maximum allowed size of ${maxBytes} bytes.`, {
              statusCode: 413,
              code: CALLING_COMPLIANCE_ERRORS.AUDIO_TOO_LARGE,
            })
          );
        }
        return next(
          new CallingError(`Invalid audio upload: ${err.message}`, {
            statusCode: 400,
            code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
          })
        );
      }
      return next(err);
    });
  };
}

module.exports = {
  createSpeechUploadMiddleware,
};
