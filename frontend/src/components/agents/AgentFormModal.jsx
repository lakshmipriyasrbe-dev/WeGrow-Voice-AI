import { useEffect, useState } from 'react';
import { Bot, Lock, X } from 'lucide-react';
import { listKnowledgeVersions } from '../../services/knowledgeService';
import { extractApiErrorMessage } from '../../services/api';
import {
  AGENT_LANGUAGE_OPTIONS,
  AGENT_LANGUAGE_SWITCH_OPTIONS,
  createIdempotencyKey,
  getAgentLanguageLabel,
  getKnowledgeTypeLabel,
} from '../../utils/formatters';

const LOCKED_GUARDRAIL_LABELS = [
  { key: 'enforceDoNotCall', label: 'Enforce Do-Not-Call protection' },
  { key: 'requireConsentVerification', label: 'Require verified calling consent' },
  { key: 'honorOptOutImmediately', label: 'Honor opt-out requests immediately' },
  { key: 'forbidUnapprovedFeesOrDiscounts', label: 'Forbid unapproved fees or discounts' },
  { key: 'forbidPlacementGuarantees', label: 'Forbid false job or placement guarantees' },
];

function buildInitialAgentState(mode, initialData) {
  const src = initialData || {};
  const instructions = src.instructions || {};
  const escalation = src.escalationRules || {};
  return {
    name: src.name || '',
    description: src.description || '',
    identity: src.identity || '',
    roleTitle: src.roleTitle || 'Admissions Counsellor',
    personalityStyle: src.personalityStyle || 'Polite, respectful, factual, and student-friendly.',
    welcomeGreeting:
      src.welcomeGreeting ||
      'Vanakkam! Welcome to WeGrow Skill Campus. I am an AI admissions assistant.',
    primaryLanguage: src.primaryLanguage || 'ta-en',
    supportedLanguages:
      Array.isArray(src.supportedLanguages) && src.supportedLanguages.length > 0
        ? [...src.supportedLanguages]
        : ['ta', 'en', 'ta-en'],
    languageSwitchingMode: src.languageSwitchingMode || 'auto_detect',
    roleAndResponsibilities:
      instructions.roleAndResponsibilities ||
      'Assist prospective students with approved WeGrow course, fee, eligibility, and FAQ details.',
    objectivesText:
      Array.isArray(instructions.objectives) && instructions.objectives.length > 0
        ? instructions.objectives.join('\n')
        : 'Identify student course interest\nShare verified WeGrow course facts\nSchedule human counsellor callback if needed',
    introductionInstructions:
      instructions.introductionInstructions ||
      'Clearly disclose that you are the WeGrow Voice AI Assistant and confirm availability to speak.',
    enquiryHandlingInstructions:
      instructions.enquiryHandlingInstructions ||
      'Answer only using linked approved KnowledgeBase versions without inventing discounts or job guarantees.',
    followUpQuestionsText: Array.isArray(instructions.followUpQuestions)
      ? instructions.followUpQuestions.join('\n')
      : 'Which course track would you like to know more about?',
    closingInstructions:
      instructions.closingInstructions || 'Thank the student and share next admissions steps.',
    unclearOrUnrelatedInstructions:
      instructions.unclearOrUnrelatedInstructions ||
      'Politely redirect off-topic queries back to WeGrow Skill Campus admissions.',
    escalateToHumanOnComplaints: escalation.escalateToHumanOnComplaints ?? true,
    escalateOnComplexFeeDispute: escalation.escalateOnComplexFeeDispute ?? true,
    escalateOnOptOutRequest: escalation.escalateOnOptOutRequest ?? true,
    maxConsecutiveClarifications: escalation.maxConsecutiveClarifications ?? 2,
    escalationMessage:
      escalation.escalationMessage ||
      'Thank you for sharing that. I will arrange for a human admissions counsellor at WeGrow to assist you further.',
    linkedKnowledgeVersionIds: Array.isArray(src.linkedKnowledgeVersions)
      ? src.linkedKnowledgeVersions.map((ref) => String(ref.knowledgeBaseId))
      : [],
    idempotencyKey: createIdempotencyKey(mode === 'create' ? 'agcr' : 'agupd'),
  };
}

export default function AgentFormModal({
  isOpen,
  mode = 'create',
  initialData = null,
  isSubmitting = false,
  serverError = '',
  onSubmit,
  onClose,
}) {
  const [form, setForm] = useState(() => buildInitialAgentState(mode, initialData));
  const [approvedKnowledge, setApprovedKnowledge] = useState([]);
  const [kbLoadError, setKbLoadError] = useState('');
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setForm(buildInitialAgentState(mode, initialData));
    setValidationError('');
    setKbLoadError('');

    let active = true;
    listKnowledgeVersions({ status: 'approved', limit: 100 })
      .then((res) => {
        if (active) setApprovedKnowledge(res.items || []);
      })
      .catch((err) => {
        if (active) {
          setKbLoadError(extractApiErrorMessage(err, 'Failed to load approved Knowledge versions.'));
        }
      });

    return () => {
      active = false;
    };
  }, [isOpen, mode, initialData]);

  if (!isOpen) return null;

  const isArchived = mode === 'edit' && initialData?.status === 'archived';
  const refreshKey = () =>
    createIdempotencyKey(mode === 'create' ? 'agcr' : 'agupd');

  function updateField(field, value) {
    setForm((prev) => ({
      ...prev,
      [field]: value,
      idempotencyKey: refreshKey(),
    }));
  }

  function toggleSupportedLanguage(langValue) {
    setForm((prev) => {
      const current = new Set(prev.supportedLanguages);
      if (current.has(langValue)) {
        if (current.size === 1) return prev;
        current.delete(langValue);
      } else {
        current.add(langValue);
      }
      const nextSupported = [...current];
      const nextPrimary = nextSupported.includes(prev.primaryLanguage)
        ? prev.primaryLanguage
        : nextSupported[0];
      return {
        ...prev,
        supportedLanguages: nextSupported,
        primaryLanguage: nextPrimary,
        idempotencyKey: refreshKey(),
      };
    });
  }

  function toggleKnowledgeId(kbId) {
    setForm((prev) => {
      const exists = prev.linkedKnowledgeVersionIds.includes(kbId);
      const nextIds = exists
        ? prev.linkedKnowledgeVersionIds.filter((id) => id !== kbId)
        : [...prev.linkedKnowledgeVersionIds, kbId];
      return {
        ...prev,
        linkedKnowledgeVersionIds: nextIds,
        idempotencyKey: refreshKey(),
      };
    });
  }

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError('');

    if (isArchived) {
      setValidationError('Archived AI Agents are terminal and cannot be modified.');
      return;
    }

    if (form.name.trim().length < 2) {
      setValidationError('Agent name must be at least 2 characters.');
      return;
    }
    if (form.identity.trim().length < 2) {
      setValidationError('Agent persona identity must be at least 2 characters.');
      return;
    }
    if (form.welcomeGreeting.trim().length < 10) {
      setValidationError('Greeting message must be at least 10 characters.');
      return;
    }

    const objectives = form.objectivesText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (objectives.length === 0) {
      setValidationError('At least one conversation objective is required.');
      return;
    }

    if (mode === 'edit' && initialData?.status === 'active' && form.linkedKnowledgeVersionIds.length === 0) {
      setValidationError('An active AI Agent must keep at least one linked approved Knowledge version.');
      return;
    }

    const followUpQuestions = form.followUpQuestionsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const supportedLanguages = form.supportedLanguages.includes(form.primaryLanguage)
      ? form.supportedLanguages
      : [form.primaryLanguage, ...form.supportedLanguages];

    onSubmit({
      idempotencyKey: form.idempotencyKey,
      name: form.name.trim(),
      description: form.description.trim(),
      identity: form.identity.trim(),
      roleTitle: form.roleTitle.trim(),
      personalityStyle: form.personalityStyle.trim(),
      welcomeGreeting: form.welcomeGreeting.trim(),
      primaryLanguage: form.primaryLanguage,
      supportedLanguages,
      languageSwitchingMode: form.languageSwitchingMode,
      instructions: {
        roleAndResponsibilities: form.roleAndResponsibilities.trim(),
        objectives,
        introductionInstructions: form.introductionInstructions.trim(),
        enquiryHandlingInstructions: form.enquiryHandlingInstructions.trim(),
        followUpQuestions,
        closingInstructions: form.closingInstructions.trim(),
        unclearOrUnrelatedInstructions: form.unclearOrUnrelatedInstructions.trim(),
      },
      escalationRules: {
        escalateToHumanOnComplaints: Boolean(form.escalateToHumanOnComplaints),
        escalateOnComplexFeeDispute: Boolean(form.escalateOnComplexFeeDispute),
        escalateOnOptOutRequest: Boolean(form.escalateOnOptOutRequest),
        maxConsecutiveClarifications: Number(form.maxConsecutiveClarifications) || 2,
        escalationMessage: form.escalationMessage.trim(),
      },
      linkedKnowledgeVersionIds: form.linkedKnowledgeVersionIds,
    });
  }

  const displayedError = validationError || serverError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-form-title"
    >
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 bg-white px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Bot className="h-5 w-5 text-indigo-600" />
            <h2 id="agent-form-title" className="text-base font-semibold text-slate-900">
              {mode === 'create' ? 'Create AI Agent' : `Edit AI Agent — ${initialData?.name || ''}`}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close AI agent form"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 p-6">
          {displayedError && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              {displayedError}
            </div>
          )}

          {/* Profile */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="agent-name" className="block text-xs font-medium text-slate-700">
                Agent Name *
              </label>
              <input
                id="agent-name"
                type="text"
                value={form.name}
                disabled={isArchived}
                onChange={(e) => updateField('name', e.target.value)}
                placeholder="e.g., WeGrow Tanglish Counsellor"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="agent-identity" className="block text-xs font-medium text-slate-700">
                Agent Identity / Persona *
              </label>
              <input
                id="agent-identity"
                type="text"
                value={form.identity}
                disabled={isArchived}
                onChange={(e) => updateField('identity', e.target.value)}
                placeholder="e.g., Priya from WeGrow Skill Campus"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="agent-role" className="block text-xs font-medium text-slate-700">
                Role Title *
              </label>
              <input
                id="agent-role"
                type="text"
                value={form.roleTitle}
                disabled={isArchived}
                onChange={(e) => updateField('roleTitle', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="agent-description" className="block text-xs font-medium text-slate-700">
                Description
              </label>
              <input
                id="agent-description"
                type="text"
                value={form.description}
                disabled={isArchived}
                onChange={(e) => updateField('description', e.target.value)}
                placeholder="Short internal summary"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div>
            <label htmlFor="agent-personality" className="block text-xs font-medium text-slate-700">
              Personality &amp; Communication Style *
            </label>
            <input
              id="agent-personality"
              type="text"
              value={form.personalityStyle}
              disabled={isArchived}
              onChange={(e) => updateField('personalityStyle', e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>

          {/* Language Config */}
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Language Configuration
            </p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="agent-primary-lang" className="block text-xs font-medium text-slate-700">
                  Primary Language
                </label>
                <select
                  id="agent-primary-lang"
                  value={form.primaryLanguage}
                  disabled={isArchived}
                  onChange={(e) => updateField('primaryLanguage', e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  {AGENT_LANGUAGE_OPTIONS.filter((opt) =>
                    form.supportedLanguages.includes(opt.value)
                  ).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="agent-switch-mode" className="block text-xs font-medium text-slate-700">
                  Language Switching Behavior
                </label>
                <select
                  id="agent-switch-mode"
                  value={form.languageSwitchingMode}
                  disabled={isArchived}
                  onChange={(e) => updateField('languageSwitchingMode', e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  {AGENT_LANGUAGE_SWITCH_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <span className="block text-xs font-medium text-slate-700">Supported Languages</span>
              <div className="mt-1.5 flex flex-wrap gap-3">
                {AGENT_LANGUAGE_OPTIONS.map((opt) => (
                  <label key={opt.value} className="inline-flex items-center gap-1.5 text-sm text-slate-700">
                    <input
                      type="checkbox"
                      checked={form.supportedLanguages.includes(opt.value)}
                      disabled={isArchived}
                      onChange={() => toggleSupportedLanguage(opt.value)}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          {/* Greeting & AI Disclosure */}
          <div className="grid grid-cols-1 gap-4">
            <div>
              <label htmlFor="agent-greeting" className="block text-xs font-medium text-slate-700">
                Greeting Message *
              </label>
              <textarea
                id="agent-greeting"
                rows={2}
                value={form.welcomeGreeting}
                disabled={isArchived}
                onChange={(e) => updateField('welcomeGreeting', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="agent-disclosure" className="block text-xs font-medium text-slate-700">
                AI Disclosure &amp; Introduction Instructions *
              </label>
              <textarea
                id="agent-disclosure"
                rows={2}
                value={form.introductionInstructions}
                disabled={isArchived}
                onChange={(e) => updateField('introductionInstructions', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="agent-objectives" className="block text-xs font-medium text-slate-700">
                Conversation Objectives (one per line) *
              </label>
              <textarea
                id="agent-objectives"
                rows={3}
                value={form.objectivesText}
                disabled={isArchived}
                onChange={(e) => updateField('objectivesText', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="agent-enquiry-instr" className="block text-xs font-medium text-slate-700">
                  Enquiry Handling Instructions *
                </label>
                <textarea
                  id="agent-enquiry-instr"
                  rows={2}
                  value={form.enquiryHandlingInstructions}
                  disabled={isArchived}
                  onChange={(e) => updateField('enquiryHandlingInstructions', e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label htmlFor="agent-unclear-instr" className="block text-xs font-medium text-slate-700">
                  Off-Topic / Unclear Query Rules *
                </label>
                <textarea
                  id="agent-unclear-instr"
                  rows={2}
                  value={form.unclearOrUnrelatedInstructions}
                  disabled={isArchived}
                  onChange={(e) => updateField('unclearOrUnrelatedInstructions', e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            </div>
          </div>

          {/* Approved Knowledge Linking */}
          <div className="space-y-2 rounded-lg border border-slate-200 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Approved Knowledge Versions
              </span>
              <span className="text-xs text-slate-500">
                {form.linkedKnowledgeVersionIds.length} selected
              </span>
            </div>

            {kbLoadError && (
              <p className="text-xs text-rose-700">{kbLoadError}</p>
            )}

            {approvedKnowledge.length === 0 ? (
              <p className="text-xs text-slate-500">
                No approved Knowledge versions found. Approve at least one Knowledge entry before activating an Agent.
              </p>
            ) : (
              <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                {approvedKnowledge.map((kb) => {
                  const checked = form.linkedKnowledgeVersionIds.includes(String(kb._id));
                  return (
                    <label
                      key={kb._id}
                      className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-100 px-3 py-2 text-xs hover:bg-slate-50"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isArchived}
                          onChange={() => toggleKnowledgeId(String(kb._id))}
                          className="rounded border-slate-300 text-indigo-600"
                        />
                        <span className="font-medium text-slate-900">{kb.title}</span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                          v{kb.version}
                        </span>
                      </div>
                      <span className="text-slate-500">
                        {getKnowledgeTypeLabel(kb.type)} • {getAgentLanguageLabel(kb.language)}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Escalation Rules */}
          <div className="space-y-3 rounded-lg border border-slate-200 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Human Escalation &amp; Handover Configuration
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={form.escalateToHumanOnComplaints}
                  disabled={isArchived}
                  onChange={(e) => updateField('escalateToHumanOnComplaints', e.target.checked)}
                />
                <span>Escalate complaints</span>
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={form.escalateOnComplexFeeDispute}
                  disabled={isArchived}
                  onChange={(e) => updateField('escalateOnComplexFeeDispute', e.target.checked)}
                />
                <span>Escalate fee disputes</span>
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={form.escalateOnOptOutRequest}
                  disabled={isArchived}
                  onChange={(e) => updateField('escalateOnOptOutRequest', e.target.checked)}
                />
                <span>Confirm opt-out requests</span>
              </label>
            </div>
            <div>
              <label htmlFor="agent-escalation-msg" className="block text-xs font-medium text-slate-700">
                Escalation Handover Message
              </label>
              <input
                id="agent-escalation-msg"
                type="text"
                value={form.escalationMessage}
                disabled={isArchived}
                onChange={(e) => updateField('escalationMessage', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>

          {/* Locked Compliance Guardrails (Strictly Non-Editable) */}
          <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4">
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-emerald-700" />
              <p className="text-xs font-semibold uppercase tracking-wide text-emerald-900">
                Locked Compliance Guardrails (Cannot Be Disabled)
              </p>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {LOCKED_GUARDRAIL_LABELS.map((item) => (
                <label key={item.key} className="flex items-center gap-2 text-xs text-emerald-900">
                  <input
                    type="checkbox"
                    checked
                    disabled
                    readOnly
                    className="rounded border-emerald-400 text-emerald-700"
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-3 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isArchived}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {isSubmitting ? 'Saving...' : mode === 'create' ? 'Create AI Agent' : 'Save Agent Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
