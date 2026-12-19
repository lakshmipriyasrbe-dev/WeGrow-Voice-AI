const INDIAN_MOBILE_REGEX = /^\+91[6-9]\d{9}$/;

function normalizeIndianMobile(rawInput) {
  if (rawInput === undefined || rawInput === null) {
    return {
      valid: false,
      raw: '',
      normalized: null,
      error: 'Mobile number is required.',
    };
  }

  const rawString = String(rawInput).trim();
  if (!rawString) {
    return {
      valid: false,
      raw: rawString,
      normalized: null,
      error: 'Mobile number is required.',
    };
  }

  // Strip common formatting characters (spaces, hyphens, dots, parentheses, leading '+')
  const digitsOnly = rawString.replace(/[\s\-().+]/g, '');
  if (!/^\d+$/.test(digitsOnly)) {
    return {
      valid: false,
      raw: rawString,
      normalized: null,
      error: 'Mobile number must contain digits only.',
    };
  }

  let tenDigits = null;
  if (digitsOnly.length === 10 && /^[6-9]\d{9}$/.test(digitsOnly)) {
    tenDigits = digitsOnly;
  } else if (digitsOnly.length === 11 && digitsOnly.startsWith('0') && /^[6-9]\d{9}$/.test(digitsOnly.slice(1))) {
    tenDigits = digitsOnly.slice(1);
  } else if (digitsOnly.length === 12 && digitsOnly.startsWith('91') && /^[6-9]\d{9}$/.test(digitsOnly.slice(2))) {
    tenDigits = digitsOnly.slice(2);
  }

  if (!tenDigits) {
    return {
      valid: false,
      raw: rawString,
      normalized: null,
      error: 'Invalid Indian mobile number. Expected a 10-digit number starting with 6-9 (optional +91 or 0 prefix).',
    };
  }

  return {
    valid: true,
    raw: rawString,
    normalized: `+91${tenDigits}`,
    error: null,
  };
}

function isValidNormalizedIndianMobile(mobile) {
  return typeof mobile === 'string' && INDIAN_MOBILE_REGEX.test(mobile);
}

function normalizePreferredLanguage(rawLang) {
  const val = String(rawLang || '').trim().toLowerCase();
  if (!val) return 'unknown';
  if (['ta', 'tamil', 'tam'].includes(val)) return 'ta';
  if (['en', 'eng', 'english'].includes(val)) return 'en';
  if (['ta-en', 'tanglish', 'tamil+english', 'tamil-english', 'both'].includes(val)) return 'ta-en';
  return 'unknown';
}

module.exports = {
  INDIAN_MOBILE_REGEX,
  normalizeIndianMobile,
  isValidNormalizedIndianMobile,
  normalizePreferredLanguage,
};
