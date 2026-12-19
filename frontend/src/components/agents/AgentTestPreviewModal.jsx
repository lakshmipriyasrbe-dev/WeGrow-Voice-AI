import { useEffect, useState } from 'react';
import { FlaskConical, ShieldCheck, X } from 'lucide-react';
import { runAgentTestPreview } from '../../services/agentService';
import { extractApiErrorMessage } from '../../services/api';
import { AGENT_LANGUAGE_OPTIONS, getAgentLanguageLabel } from '../../utils/formatters';
import StatusBadge from '../StatusBadge';

export default function AgentTestPreviewModal({ isOpen, agent, onClose }) {
  const supported =
    Array.isArray(agent?.supportedLanguages) && agent.supportedLanguages.length > 0
      ? agent.supportedLanguages
      : ['ta-en'];

  const [samplePrompt, setSamplePrompt] = useState('');
  const [preferredLanguage, setPreferredLanguage] = useState(
    agent?.primaryLanguage || supported[0]
  );
  const [consentStatus, setConsentStatus] = useState('granted');
  const [doNotCall, setDoNotCall] = useState(false);

  const [isRunning, setIsRunning] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (isOpen && agent) {
      setPreferredLanguage(agent.primaryLanguage || supported[0]);
      setSamplePrompt('');
      setConsentStatus('granted');
      setDoNotCall(false);
      setErrorMessage('');
      setResult(null);
    }
  }, [isOpen, agent]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isOpen || !agent) return null;

  async function handleRunSimulation(e) {
    e.preventDefault();
    setErrorMessage('');

    const trimmed = samplePrompt.trim();
    if (trimmed.length < 2) {
      setErrorMessage('Enter a sample student message (at least 2 characters).');
      return;
    }

    setIsRunning(true);
    try {
      const response = await runAgentTestPreview(agent._id, {
        samplePrompt: trimmed,
        preferredLanguage,
        simulatedLeadState: {
          doNotCall,
          consentStatus,
        },
      });
      setResult(response);
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to run deterministic test preview.'));
    } finally {
      setIsRunning(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="test-preview-title"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="flex items-start gap-2.5">
            <FlaskConical className="mt-0.5 h-5 w-5 text-indigo-600" />
            <div>
              <h2 id="test-preview-title" className="text-base font-semibold text-slate-900">
                Agent Test Preview — {agent.name}
              </h2>
              <p className="mt-0.5 text-xs font-semibold text-amber-700">
                Deterministic Simulation – Not a Real AI Conversation
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close test preview"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 p-6">
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
            <strong>Deterministic Simulation – Not a Real AI Conversation:</strong> Validates linked approved Knowledge entries and compliance guardrails locally without calling OpenAI, STT/TTS, or telephony.
          </div>

          {errorMessage && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              {errorMessage}
            </div>
          )}

          <form onSubmit={handleRunSimulation} className="space-y-4">
            <div>
              <label htmlFor="preview-prompt" className="block text-xs font-medium text-slate-700">
                Sample Student Message *
              </label>
              <textarea
                id="preview-prompt"
                rows={3}
                value={samplePrompt}
                onChange={(e) => setSamplePrompt(e.target.value)}
                placeholder="e.g., Tell me about the Full Stack course syllabus and fee structure"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="preview-language" className="block text-xs font-medium text-slate-700">
                  Response Language
                </label>
                <select
                  id="preview-language"
                  value={preferredLanguage}
                  onChange={(e) => setPreferredLanguage(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  {AGENT_LANGUAGE_OPTIONS.filter((opt) => supported.includes(opt.value)).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="preview-consent" className="block text-xs font-medium text-slate-700">
                  Simulated Consent Status
                </label>
                <select
                  id="preview-consent"
                  value={consentStatus}
                  onChange={(e) => setConsentStatus(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="granted">Granted</option>
                  <option value="unknown">Unknown</option>
                  <option value="opted_out">Opted Out</option>
                </select>
              </div>

              <div className="flex items-end pb-2">
                <label className="inline-flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={doNotCall}
                    onChange={(e) => setDoNotCall(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span>Simulated Do-Not-Call</span>
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={isRunning}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {isRunning ? 'Simulating...' : 'Run Deterministic Preview'}
              </button>
            </div>
          </form>

          {result && (
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-emerald-700" />
                  <span className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                    Simulation Result ({getAgentLanguageLabel(result.agentProfileSummary?.responseLanguage)})
                  </span>
                </div>
                <StatusBadge
                  variant={
                    result.complianceChecks?.outcome === 'COMPLIANT_STANDARD_REPLY'
                      ? 'success'
                      : 'warning'
                  }
                >
                  {result.complianceChecks?.outcome}
                </StatusBadge>
              </div>

              {result.complianceChecks?.blockedReason && (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {result.complianceChecks.blockedReason}
                </p>
              )}

              <div>
                <p className="text-xs font-medium text-slate-500">Simulated Response</p>
                <p className="mt-1 whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-800">
                  {result.simulatedResponse}
                </p>
              </div>

              {Array.isArray(result.matchedKnowledgeSources) &&
                result.matchedKnowledgeSources.length > 0 && (
                  <div>
                    <p className="text-xs font-medium text-slate-500">Matched Approved Knowledge</p>
                    <ul className="mt-1 space-y-1 text-xs text-slate-700">
                      {result.matchedKnowledgeSources.map((src) => (
                        <li key={src.knowledgeBaseId}>
                          • {src.title} (v{src.version})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
