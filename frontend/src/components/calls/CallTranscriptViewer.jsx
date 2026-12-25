import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, MessageSquare, RefreshCw, User } from 'lucide-react';
import { getCallServiceErrorMessage, listCallTurns } from '../../services/callService';
import { formatDateTime } from '../../utils/formatters';
import StatusBadge from '../StatusBadge';

const DEFAULT_TURNS_LIMIT = 50;

function mergeSortedUniqueTurns(existingTurns, incomingTurns) {
  const byKey = new Map();
  const seenSequences = new Set();

  for (const turn of [...existingTurns, ...incomingTurns]) {
    if (!turn) continue;
    const seq = Number(turn.turnSequence);
    const key = turn._id ? `id:${String(turn._id)}` : `seq:${seq}`;
    if (byKey.has(key) || (Number.isFinite(seq) && seenSequences.has(seq))) {
      continue;
    }
    byKey.set(key, turn);
    if (Number.isFinite(seq)) {
      seenSequences.add(seq);
    }
  }

  return Array.from(byKey.values()).sort(
    (a, b) => Number(a.turnSequence || 0) - Number(b.turnSequence || 0)
  );
}

function findLatestOutcomeSummary(turns = []) {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t && t.outcomeSummary && typeof t.outcomeSummary === 'object') {
      return t.outcomeSummary;
    }
  }
  return null;
}

export default function CallTranscriptViewer({
  callSessionId,
  turnsCount = null,
  pageSize = DEFAULT_TURNS_LIMIT,
  onOutcomeSummaryChange = null,
}) {
  const [turns, setTurns] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [loadMoreError, setLoadMoreError] = useState('');
  const [hasMore, setHasMore] = useState(false);

  const inFlightRef = useRef(false);
  const activeSessionRef = useRef(callSessionId);

  const computeHasMore = useCallback(
    (mergedTurns, returnedTurns, apiLimit) => {
      if (!Array.isArray(returnedTurns) || returnedTurns.length === 0) {
        return false;
      }
      const effectiveLimit = Number(apiLimit || pageSize || DEFAULT_TURNS_LIMIT);
      if (typeof turnsCount === 'number' && mergedTurns.length >= turnsCount) {
        return false;
      }
      if (typeof turnsCount === 'number' && mergedTurns.length < turnsCount) {
        return true;
      }
      return returnedTurns.length >= effectiveLimit;
    },
    [pageSize, turnsCount]
  );

  const loadInitialTurns = useCallback(async () => {
    if (!callSessionId || inFlightRef.current) return;
    activeSessionRef.current = callSessionId;
    inFlightRef.current = true;
    setIsLoading(true);
    setErrorMessage('');
    setLoadMoreError('');

    try {
      const data = await listCallTurns(callSessionId, {
        limit: pageSize,
        afterSequence: 0,
      });
      if (activeSessionRef.current !== callSessionId) return;

      const incoming = Array.isArray(data?.turns) ? data.turns : [];
      const sorted = mergeSortedUniqueTurns([], incoming);
      setTurns(sorted);
      setHasMore(computeHasMore(sorted, incoming, data?.pagination?.limit));
      if (typeof onOutcomeSummaryChange === 'function') {
        onOutcomeSummaryChange(findLatestOutcomeSummary(sorted));
      }
    } catch (err) {
      if (activeSessionRef.current !== callSessionId) return;
      setTurns([]);
      setHasMore(false);
      setErrorMessage(getCallServiceErrorMessage(err, 'Failed to load conversation transcript.'));
    } finally {
      if (activeSessionRef.current === callSessionId) {
        setIsLoading(false);
      }
      inFlightRef.current = false;
    }
  }, [callSessionId, computeHasMore, onOutcomeSummaryChange, pageSize]);

  useEffect(() => {
    activeSessionRef.current = callSessionId;
    inFlightRef.current = false;
    setTurns([]);
    setHasMore(false);
    loadInitialTurns();
  }, [callSessionId, loadInitialTurns]);

  async function handleLoadMore() {
    if (!callSessionId || inFlightRef.current || isLoading || isLoadingMore || !hasMore) {
      return;
    }

    const lastSequence =
      turns.length > 0 ? Number(turns[turns.length - 1]?.turnSequence || 0) : 0;

    inFlightRef.current = true;
    setIsLoadingMore(true);
    setLoadMoreError('');

    try {
      const data = await listCallTurns(callSessionId, {
        limit: pageSize,
        afterSequence: lastSequence,
      });
      if (activeSessionRef.current !== callSessionId) return;

      const incoming = Array.isArray(data?.turns) ? data.turns : [];
      const prevCount = turns.length;
      const merged = mergeSortedUniqueTurns(turns, incoming);
      setTurns(merged);

      if (incoming.length === 0 || merged.length === prevCount) {
        setHasMore(false);
      } else {
        setHasMore(computeHasMore(merged, incoming, data?.pagination?.limit));
      }

      if (typeof onOutcomeSummaryChange === 'function') {
        const latest = findLatestOutcomeSummary(merged);
        if (latest) onOutcomeSummaryChange(latest);
      }
    } catch (err) {
      if (activeSessionRef.current !== callSessionId) return;
      setLoadMoreError(
        getCallServiceErrorMessage(err, 'Failed to load additional conversation turns.')
      );
    } finally {
      inFlightRef.current = false;
      setIsLoadingMore(false);
    }
  }

  return (
    <section
      aria-label="Conversation Transcript"
      className="rounded-xl border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <MessageSquare className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Conversation Transcript</h2>
            <p className="text-xs text-slate-500">
              Ordered simulated conversation turns (audio recording is disabled)
            </p>
          </div>
        </div>

        <StatusBadge variant="neutral">
          {typeof turnsCount === 'number'
            ? `${turns.length} / ${turnsCount} Turn(s) Loaded`
            : `${turns.length} Turn(s) Loaded`}
        </StatusBadge>
      </div>

      <div className="p-5">
        {isLoading ? (
          <div className="space-y-3" aria-label="Loading conversation transcript">
            <div className="h-16 w-4/5 animate-pulse rounded-lg bg-slate-100" />
            <div className="ml-auto h-16 w-4/5 animate-pulse rounded-lg bg-slate-100" />
            <div className="h-16 w-3/4 animate-pulse rounded-lg bg-slate-100" />
          </div>
        ) : errorMessage ? (
          <div
            role="alert"
            className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center"
          >
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={loadInitialTurns}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </button>
          </div>
        ) : turns.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-6 py-10 text-center">
            <MessageSquare className="h-8 w-8 text-slate-400" />
            <p className="mt-2 text-sm font-medium text-slate-700">
              No conversation turns recorded
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-500">
              This call session does not have any persisted simulated student or AI counsellor
              conversation turns yet.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <ol className="space-y-3" aria-label="Transcript turns list">
              {turns.map((turn) => {
                const isAssistant = turn.role === 'assistant';
                const speechMeta = turn.speechMetadata;

                return (
                  <li
                    key={turn._id || `${turn.turnId}-${turn.turnSequence}`}
                    data-testid={`transcript-turn-${turn.turnSequence}`}
                    className={`rounded-xl border p-4 ${
                      isAssistant
                        ? 'border-indigo-200 bg-indigo-50/40'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                            isAssistant
                              ? 'bg-indigo-100 text-indigo-800'
                              : 'bg-emerald-100 text-emerald-800'
                          }`}
                        >
                          {isAssistant ? (
                            <Bot className="h-3.5 w-3.5" />
                          ) : (
                            <User className="h-3.5 w-3.5" />
                          )}
                          {isAssistant ? 'AI Counsellor' : 'Student'}
                        </span>

                        <span className="font-mono text-xs text-slate-500">
                          #{turn.turnSequence}
                        </span>

                        {turn.language && (
                          <StatusBadge variant="neutral">{turn.language}</StatusBadge>
                        )}
                        {turn.conversationStage && (
                          <StatusBadge variant="neutral">{turn.conversationStage}</StatusBadge>
                        )}
                        {turn.requiresHumanHandover && (
                          <StatusBadge variant="warning">Handover Triggered</StatusBadge>
                        )}
                        {turn.optOutDetected && (
                          <StatusBadge variant="danger">Opt-Out Detected</StatusBadge>
                        )}
                      </div>

                      {turn.createdAt && (
                        <span className="text-xs text-slate-500">
                          {formatDateTime(turn.createdAt)}
                        </span>
                      )}
                    </div>

                    <p className="mt-2.5 whitespace-pre-wrap text-sm leading-relaxed text-slate-900">
                      {turn.content}
                    </p>

                    {(turn.handoverReason ||
                      turn.optOutReason ||
                      (Array.isArray(turn.citedKnowledgeIds) &&
                        turn.citedKnowledgeIds.length > 0) ||
                      speechMeta?.isSpeechTurn) && (
                      <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-200/70 pt-2.5 text-[11px] text-slate-600">
                        {Array.isArray(turn.citedKnowledgeIds) &&
                          turn.citedKnowledgeIds.length > 0 && (
                            <span className="rounded bg-white px-2 py-0.5 ring-1 ring-slate-200">
                              Knowledge Refs: {turn.citedKnowledgeIds.length}
                            </span>
                          )}
                        {turn.handoverReason && (
                          <span className="rounded bg-amber-50 px-2 py-0.5 text-amber-800 ring-1 ring-amber-200">
                            Handover Reason: {turn.handoverReason}
                          </span>
                        )}
                        {turn.optOutReason && (
                          <span className="rounded bg-rose-50 px-2 py-0.5 text-rose-800 ring-1 ring-rose-200">
                            Opt-Out Reason: {turn.optOutReason}
                          </span>
                        )}
                        {speechMeta?.isSpeechTurn && (
                          <span className="rounded bg-slate-100 px-2 py-0.5 text-slate-700">
                            Simulated Speech:{' '}
                            {speechMeta.ttsAudioFormat || speechMeta.inputAudioFormat || 'audio'}
                            {speechMeta.ttsDurationMs
                              ? ` • TTS ${speechMeta.ttsDurationMs}ms`
                              : speechMeta.inputDurationMs
                                ? ` • Input ${speechMeta.inputDurationMs}ms`
                                : ''}
                            {speechMeta.outputAudioSha256
                              ? ` • SHA ${String(speechMeta.outputAudioSha256).slice(0, 8)}`
                              : ''}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>

            {loadMoreError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
              >
                <span>{loadMoreError}</span>
                <button
                  type="button"
                  onClick={handleLoadMore}
                  disabled={isLoadingMore}
                  className="font-semibold underline hover:text-rose-900 disabled:opacity-50"
                >
                  Retry
                </button>
              </div>
            )}

            {hasMore && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={handleLoadMore}
                  disabled={isLoadingMore}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isLoadingMore ? 'Loading more turns...' : 'Load More Turns'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
