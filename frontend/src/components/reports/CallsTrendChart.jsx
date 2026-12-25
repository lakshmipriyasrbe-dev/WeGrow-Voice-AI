import { formatInteger } from '../../services/reportService';

export default function CallsTrendChart({ callsByDay = [], isLoading = false }) {
  return (
    <section
      aria-label="Daily Call Trend"
      className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Daily Call Trend (IST)</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Simulated sessions per IST calendar day vs connected calls
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-slate-300" />
            Total Sessions
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-indigo-600" />
            Connected
          </span>
        </div>
      </div>

      {isLoading ? (
        <div className="mt-4 h-48 animate-pulse rounded-lg bg-slate-100" />
      ) : callsByDay.length === 0 ? (
        <div className="mt-4 flex min-h-44 items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
          <p className="text-sm font-medium text-slate-600">
            No report data is available for the selected filters.
          </p>
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto">
          {(() => {
            const maxVal = Math.max(1, ...callsByDay.map((d) => d.totalCalls || 0));
            const chartHeight = 160;
            const barWidth = 34;
            const gap = 22;
            const leftPad = 24;
            const svgWidth = Math.max(360, leftPad * 2 + callsByDay.length * (barWidth + gap));

            return (
              <svg
                role="img"
                aria-label="Daily call volume SVG bar chart"
                viewBox={`0 0 ${svgWidth} ${chartHeight + 36}`}
                className="h-52 w-full min-w-[340px]"
              >
                <line
                  x1={leftPad - 8}
                  y1={chartHeight}
                  x2={svgWidth - 12}
                  y2={chartHeight}
                  stroke="#e2e8f0"
                  strokeWidth="1"
                />
                {callsByDay.map((day, idx) => {
                  const total = day.totalCalls || 0;
                  const connected = day.connectedCalls || 0;
                  const unanswered = Math.max(0, (day.noAnswerCalls || 0) + (day.failedCalls || 0));
                  const rawTotalHeight = Math.round((total / maxVal) * (chartHeight - 24));
                  const rawConnectedHeight = Math.round((connected / maxVal) * (chartHeight - 24));
                  const totalHeight = total > 0 ? Math.max(4, rawTotalHeight) : 0;
                  const connectedHeight = connected > 0 ? Math.max(4, rawConnectedHeight) : 0;
                  const x = leftPad + idx * (barWidth + gap);
                  const totalY = chartHeight - totalHeight;
                  const connectedY = chartHeight - connectedHeight;
                  const safeDateKey =
                    typeof day?.dateKey === 'string' && day.dateKey.trim()
                      ? day.dateKey.trim()
                      : '';
                  const dateLabel = safeDateKey.length >= 5 ? safeDateKey.slice(5) : safeDateKey || '—';

                  return (
                    <g key={safeDateKey || `day-${idx}`}>
                      <title>
                        {`${safeDateKey || 'Unknown date'}: Total ${formatInteger(total)}, Connected ${formatInteger(connected)}, Unanswered/Failed ${formatInteger(unanswered)}`}
                      </title>
                      <rect
                        x={x}
                        y={totalY}
                        width={barWidth}
                        height={totalHeight}
                        rx="4"
                        fill="#cbd5e1"
                      />
                      <rect
                        x={x + 5}
                        y={connectedY}
                        width={barWidth - 10}
                        height={connectedHeight}
                        rx="3"
                        fill="#4f46e5"
                      />
                      <text
                        x={x + barWidth / 2}
                        y={Math.max(12, totalY - 5)}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#334155"
                        fontWeight="600"
                      >
                        {total}
                      </text>
                      <text
                        x={x + barWidth / 2}
                        y={chartHeight + 16}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#64748b"
                      >
                        {dateLabel}
                      </text>
                    </g>
                  );
                })}
              </svg>
            );
          })()}
        </div>
      )}
    </section>
  );
}
