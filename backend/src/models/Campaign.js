const mongoose = require('mongoose');
const {
  DEFAULT_TIMEZONE,
  DEFAULT_ALLOWED_DAYS,
  ALLOWED_CALLING_DAYS,
  validateCampaignSchedule,
} = require('../utils/campaignSchedule');
const { CAMPAIGN_LANGUAGES, CAMPAIGN_STATUSES } = require('../utils/campaignLifecycle');

const callingWindowSchema = new mongoose.Schema(
  {
    startTime: {
      type: String,
      required: true,
      trim: true,
      default: '09:30',
    },
    endTime: {
      type: String,
      required: true,
      trim: true,
      default: '19:30',
    },
    timezone: {
      type: String,
      required: true,
      trim: true,
      default: DEFAULT_TIMEZONE,
    },
    allowedDays: {
      type: [String],
      enum: ALLOWED_CALLING_DAYS,
      default: () => [...DEFAULT_ALLOWED_DAYS],
    },
  },
  { _id: false }
);

const campaignSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    objective: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 300,
    },
    language: {
      type: String,
      enum: CAMPAIGN_LANGUAGES,
      required: true,
    },
    startDate: {
      type: Date,
      required: true,
    },
    startDateKey: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'startDateKey must be YYYY-MM-DD.'],
    },
    endDate: {
      type: Date,
      required: true,
    },
    endDateKey: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'endDateKey must be YYYY-MM-DD.'],
    },
    callingWindow: {
      type: callingWindowSchema,
      required: true,
      default: () => ({
        startTime: '09:30',
        endTime: '19:30',
        timezone: DEFAULT_TIMEZONE,
        allowedDays: [...DEFAULT_ALLOWED_DAYS],
      }),
    },
    assignedStaff: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: CAMPAIGN_STATUSES,
      default: 'draft',
    },
    activatedAt: {
      type: Date,
      default: null,
    },
    pausedAt: {
      type: Date,
      default: null,
    },
    resumedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    defaultAgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAgent',
      default: null,
    },
    callingPolicy: {
      type: new mongoose.Schema(
        {
          maxAttemptsPerCampaignLead: {
            type: Number,
            min: 1,
            max: 5,
            default: null,
          },
          minAttemptCooldownMinutes: {
            type: Number,
            min: 5,
            max: 10080,
            default: null,
          },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

campaignSchema.pre('validate', function normalizeAndValidateCampaign(next) {
  try {
    const startInput =
      this.startDateKey && !this.isModified('startDate') ? this.startDateKey : this.startDate;
    const endInput =
      this.endDateKey && !this.isModified('endDate') ? this.endDateKey : this.endDate;

    const normalized = validateCampaignSchedule({
      startDate: startInput,
      endDate: endInput,
      callingWindow: this.callingWindow
        ? typeof this.callingWindow.toObject === 'function'
          ? this.callingWindow.toObject()
          : this.callingWindow
        : undefined,
    });

    this.startDate = normalized.startDate;
    this.startDateKey = normalized.startDateKey;
    this.endDate = normalized.endDate;
    this.endDateKey = normalized.endDateKey;
    this.callingWindow = normalized.callingWindow;

    if (Array.isArray(this.assignedStaff) && this.assignedStaff.length > 0) {
      const seen = new Set();
      const deduped = [];
      for (const staffId of this.assignedStaff) {
        const key = String(staffId);
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(staffId);
        }
      }
      this.assignedStaff = deduped;
    }

    return next();
  } catch (err) {
    return next(err);
  }
});

campaignSchema.index({ status: 1, createdAt: -1 });
campaignSchema.index({ language: 1, status: 1 });
campaignSchema.index({ assignedStaff: 1, status: 1 });
campaignSchema.index({ startDate: 1, endDate: 1 });
campaignSchema.index({ startDateKey: 1, endDateKey: 1 });

const Campaign = mongoose.model('Campaign', campaignSchema);

module.exports = Campaign;
module.exports.CAMPAIGN_LANGUAGES = CAMPAIGN_LANGUAGES;
module.exports.CAMPAIGN_STATUSES = CAMPAIGN_STATUSES;
