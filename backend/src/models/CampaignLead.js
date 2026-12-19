const mongoose = require('mongoose');

const SELECTION_MODES = Object.freeze(['individual', 'filter']);
const ELIGIBILITY_SNAPSHOTS = Object.freeze(['eligible', 'excluded']);

const campaignLeadSchema = new mongoose.Schema(
  {
    campaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Campaign',
      required: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
    },
    selectionMode: {
      type: String,
      enum: SELECTION_MODES,
      required: true,
      default: 'individual',
    },
    eligibilityAtSelection: {
      type: String,
      enum: ELIGIBILITY_SNAPSHOTS,
      required: true,
    },
    exclusionReasonAtSelection: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    addedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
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

campaignLeadSchema.index({ campaignId: 1, leadId: 1 }, { unique: true });
campaignLeadSchema.index({ campaignId: 1, createdAt: -1 });
campaignLeadSchema.index({ leadId: 1 });

const CampaignLead = mongoose.model('CampaignLead', campaignLeadSchema);

module.exports = CampaignLead;
module.exports.SELECTION_MODES = SELECTION_MODES;
module.exports.ELIGIBILITY_SNAPSHOTS = ELIGIBILITY_SNAPSHOTS;
