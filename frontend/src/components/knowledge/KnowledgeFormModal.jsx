import { useEffect, useState } from 'react';
import { BookOpen, X } from 'lucide-react';
import {
  AGENT_LANGUAGE_OPTIONS,
  KNOWLEDGE_POLICY_CATEGORY_OPTIONS,
  KNOWLEDGE_TYPE_OPTIONS,
  createIdempotencyKey,
} from '../../utils/formatters';

function buildInitialState(mode, initialData, series) {
  const source = initialData || {};
  const type = source.type || series?.type || 'course';
  return {
    type,
    language: source.language || series?.language || 'ta-en',
    title: source.title || series?.title || '',
    summary: source.summary || '',
    content: source.content || '',
    keywordsText: Array.isArray(source.keywords) ? source.keywords.join(', ') : '',
    courseName: source.courseDetails?.courseName || '',
    duration: source.courseDetails?.duration || '',
    eligibility: source.courseDetails?.eligibility || '',
    feesSummary: source.courseDetails?.feesSummary || '',
    trainingMode: source.courseDetails?.trainingMode || '',
    placementGuidance: source.courseDetails?.placementGuidance || '',
    faqQuestion: source.faqDetails?.question || '',
    faqAnswer: source.faqDetails?.answer || '',
    policyCategory: source.policyDetails?.policyCategory || '',
    policyRulesText: Array.isArray(source.policyDetails?.rules)
      ? source.policyDetails.rules.join('\n')
      : '',
    // Keep stable per open/edit cycle; refreshed when fields change so retry of identical payload stays idempotent
    idempotencyKey: createIdempotencyKey(mode === 'createSeries' ? 'ksc' : mode === 'createRevision' ? 'ksrev' : 'kbupd'),
  };
}

export default function KnowledgeFormModal({
  isOpen,
  mode = 'createSeries',
  initialData = null,
  series = null,
  isSubmitting = false,
  serverError = '',
  onSubmit,
  onClose,
}) {
  const [form, setForm] = useState(() => buildInitialState(mode, initialData, series));
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setForm(buildInitialState(mode, initialData, series));
      setValidationError('');
    }
  }, [isOpen, mode, initialData, series]);

  if (!isOpen) return null;

  const isLockedNonDraft = mode === 'editDraft' && initialData && initialData.status !== 'draft';
  const heading =
    mode === 'createSeries'
      ? 'Create Knowledge Series'
      : mode === 'createRevision'
        ? `Create Draft Revision (${series?.title || 'Series'})`
        : `Edit Draft v${initialData?.version ?? ''}`;

  function updateField(field, value) {
    setForm((prev) => ({
      ...prev,
      [field]: value,
      idempotencyKey: createIdempotencyKey(
        mode === 'createSeries' ? 'ksc' : mode === 'createRevision' ? 'ksrev' : 'kbupd'
      ),
    }));
  }

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError('');

    if (isLockedNonDraft) {
      setValidationError('Approved and archived versions are immutable and cannot be edited.');
      return;
    }

    const title = form.title.trim();
    const content = form.content.trim();
    if (title.length < 2) {
      setValidationError('Title must be at least 2 characters.');
      return;
    }
    if (content.length < 10) {
      setValidationError('Knowledge content must be at least 10 characters.');
      return;
    }

    const keywords = form.keywordsText
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);

    const payload = {
      idempotencyKey: form.idempotencyKey,
      ...(mode === 'createSeries' ? { type: form.type } : {}),
      language: form.language,
      title,
      summary: form.summary.trim(),
      content,
      keywords,
    };

    const effectiveType = mode === 'createSeries' ? form.type : series?.type || initialData?.type;
    if (effectiveType === 'course') {
      payload.courseDetails = {
        courseName: form.courseName.trim(),
        duration: form.duration.trim(),
        eligibility: form.eligibility.trim(),
        feesSummary: form.feesSummary.trim(),
        trainingMode: form.trainingMode.trim(),
        placementGuidance: form.placementGuidance.trim(),
      };
    } else if (effectiveType === 'faq') {
      payload.faqDetails = {
        question: form.faqQuestion.trim(),
        answer: form.faqAnswer.trim(),
      };
    } else if (effectiveType === 'policy') {
      payload.policyDetails = {
        policyCategory: form.policyCategory,
        rules: form.policyRulesText
          .split('\n')
          .map((r) => r.trim())
          .filter(Boolean),
      };
    }

    onSubmit(payload);
  }

  const effectiveType = mode === 'createSeries' ? form.type : series?.type || initialData?.type || 'course';
  const displayedError = validationError || serverError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="knowledge-form-title"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 bg-white px-6 py-4">
          <div className="flex items-center gap-2.5">
            <BookOpen className="h-5 w-5 text-indigo-600" />
            <h2 id="knowledge-form-title" className="text-base font-semibold text-slate-900">
              {heading}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close knowledge modal"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-6">
          {isLockedNonDraft && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              This version is immutable ({initialData?.status}). Create a new revision draft on the series instead.
            </div>
          )}

          {displayedError && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              {displayedError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {mode === 'createSeries' && (
              <div>
                <label htmlFor="kb-type" className="block text-xs font-medium text-slate-700">
                  Category
                </label>
                <select
                  id="kb-type"
                  value={form.type}
                  onChange={(e) => updateField('type', e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                >
                  {KNOWLEDGE_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label htmlFor="kb-language" className="block text-xs font-medium text-slate-700">
                Language
              </label>
              <select
                id="kb-language"
                value={form.language}
                disabled={isLockedNonDraft}
                onChange={(e) => updateField('language', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {AGENT_LANGUAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="kb-title" className="block text-xs font-medium text-slate-700">
              Title *
            </label>
            <input
              id="kb-title"
              type="text"
              value={form.title}
              disabled={isLockedNonDraft}
              onChange={(e) => updateField('title', e.target.value)}
              placeholder="e.g., Full Stack Web Development"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="kb-summary" className="block text-xs font-medium text-slate-700">
              Summary
            </label>
            <input
              id="kb-summary"
              type="text"
              value={form.summary}
              disabled={isLockedNonDraft}
              onChange={(e) => updateField('summary', e.target.value)}
              placeholder="Concise approved overview for AI preview and staff reference"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="kb-content" className="block text-xs font-medium text-slate-700">
              Approved Knowledge Content *
            </label>
            <textarea
              id="kb-content"
              rows={4}
              value={form.content}
              disabled={isLockedNonDraft}
              onChange={(e) => updateField('content', e.target.value)}
              placeholder="Enter accurate curriculum, eligibility, fee rules, or policy details..."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="kb-keywords" className="block text-xs font-medium text-slate-700">
              Keywords (comma-separated)
            </label>
            <input
              id="kb-keywords"
              type="text"
              value={form.keywordsText}
              disabled={isLockedNonDraft}
              onChange={(e) => updateField('keywordsText', e.target.value)}
              placeholder="e.g., full stack, react, fees, duration"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {effectiveType === 'course' && (
            <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Course Details
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <input
                  type="text"
                  aria-label="Course Name"
                  placeholder="Course name"
                  value={form.courseName}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('courseName', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  aria-label="Course Duration"
                  placeholder="Duration (e.g., 6 Months)"
                  value={form.duration}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('duration', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  aria-label="Eligibility"
                  placeholder="Eligibility criteria"
                  value={form.eligibility}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('eligibility', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  aria-label="Fees Summary"
                  placeholder="Approved fees & installment rules"
                  value={form.feesSummary}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('feesSummary', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  aria-label="Training Mode"
                  placeholder="Training mode (Offline/Hybrid/Online)"
                  value={form.trainingMode}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('trainingMode', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
                <input
                  type="text"
                  aria-label="Placement Guidance"
                  placeholder="Placement assistance note (no job guarantees)"
                  value={form.placementGuidance}
                  disabled={isLockedNonDraft}
                  onChange={(e) => updateField('placementGuidance', e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                />
              </div>
            </div>
          )}

          {effectiveType === 'faq' && (
            <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                FAQ Details
              </p>
              <input
                type="text"
                aria-label="FAQ Question"
                placeholder="Student question"
                value={form.faqQuestion}
                disabled={isLockedNonDraft}
                onChange={(e) => updateField('faqQuestion', e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              />
              <textarea
                rows={2}
                aria-label="FAQ Answer"
                placeholder="Approved answer"
                value={form.faqAnswer}
                disabled={isLockedNonDraft}
                onChange={(e) => updateField('faqAnswer', e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              />
            </div>
          )}

          {effectiveType === 'policy' && (
            <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Policy Details
              </p>
              <select
                aria-label="Policy Category"
                value={form.policyCategory}
                disabled={isLockedNonDraft}
                onChange={(e) => updateField('policyCategory', e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                <option value="">Select policy category</option>
                {KNOWLEDGE_POLICY_CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <textarea
                rows={3}
                aria-label="Policy Rules"
                placeholder="Enter policy rules (one per line)"
                value={form.policyRulesText}
                disabled={isLockedNonDraft}
                onChange={(e) => updateField('policyRulesText', e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              />
            </div>
          )}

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
              disabled={isSubmitting || isLockedNonDraft}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {isSubmitting
                ? 'Saving...'
                : mode === 'createSeries'
                  ? 'Create Series & Draft'
                  : mode === 'createRevision'
                    ? 'Create Draft Revision'
                    : 'Save Draft'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
