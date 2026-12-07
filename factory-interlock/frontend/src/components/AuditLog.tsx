import { useState } from 'react';
import { DIRECTIONS, Mode, api } from '../api';
import { usePoll } from '../hooks';
import { MODE_STYLE } from './Intersection';

const EVENT_TYPES = [
  'PHASE_CHANGE',
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  'EMERGENCY_DETECTED',
  'EMERGENCY_CLEARED',
  'MODE_CHANGE',
  'MANUAL_GREEN_REQUEST',
  'MANUAL_SUPERSEDED',
  'MANUAL_CANCELLED',
  'MANUAL_EXPIRED',
  'RETURN_TO_AUTOMATIC',
  'COMMAND_REJECTED',
  'CONTROLLER_COMMAND',
  'CONTROLLER_ACK',
  'CONTROLLER_TIMEOUT',
  'STALE_CONTROLLER_RESPONSE',
  'FAIL_SAFE_ENGAGED',
  'RECOVERY_REQUESTED',
  'RECOVERED',
  'RECOVERY_STARTED',
  'TELEMETRY_STALE',
  'TELEMETRY_IGNORED',
];

const typeColor = (t: string) =>
  t.includes('FAIL') || t.includes('REJECT') || t.includes('TIMEOUT')
    ? 'text-amber-300'
    : t.includes('EMERGENCY')
      ? 'text-red-300'
      : t.includes('MANUAL')
        ? 'text-violet-300'
        : t === 'PHASE_CHANGE'
          ? 'text-emerald-300'
          : 'text-zinc-300';

export function AuditLog({ junctionId }: { junctionId: string }) {
  const [eventType, setEventType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [hideCommands, setHideCommands] = useState(true);

  const effectiveType = eventType || (hideCommands ? EVENT_TYPES.filter((t) => !['CONTROLLER_COMMAND', 'CONTROLLER_ACK'].includes(t)).join(',') : '');
  const { data, error, loading } = usePoll(
    () => api.history(junctionId, { event_type: effectiveType, direction, mode }, 150),
    2000,
    [junctionId, effectiveType, direction, mode],
  );

  return (
    <section className="panel">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="panel-title !mb-0 mr-auto">Audit log {data && <span className="text-zinc-600">({data.total})</span>}</div>
        <select className="input" value={eventType} onChange={(e) => setEventType(e.target.value)}>
          <option value="">All event types</option>
          {EVENT_TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select className="input" value={direction} onChange={(e) => setDirection(e.target.value)}>
          <option value="">All directions</option>
          {DIRECTIONS.map((d) => (
            <option key={d}>{d}</option>
          ))}
        </select>
        <select className="input" value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="">All modes</option>
          {['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-xs text-zinc-400">
          <input type="checkbox" checked={hideCommands} disabled={!!eventType} onChange={(e) => setHideCommands(e.target.checked)} />
          hide controller chatter
        </label>
      </div>
      {error && <div className="mb-2 text-xs text-amber-300">Could not load history: {error}</div>}
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-zinc-900 text-zinc-500">
            <tr>
              <th className="py-1 pr-2 font-medium">Time</th>
              <th className="py-1 pr-2 font-medium">Event</th>
              <th className="py-1 pr-2 font-medium">Mode</th>
              <th className="py-1 pr-2 font-medium">Dir</th>
              <th className="py-1 font-medium">Message</th>
            </tr>
          </thead>
          <tbody>
            {loading && !data && (
              <tr>
                <td colSpan={5} className="py-4 text-center text-zinc-500">Loading…</td>
              </tr>
            )}
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={5} className="py-4 text-center text-zinc-500">No matching entries.</td>
              </tr>
            )}
            {data?.items.map((a) => (
              <tr key={a.id} className="border-t border-zinc-800/70 align-top">
                <td className="whitespace-nowrap py-1 pr-2 font-mono text-zinc-500">{new Date(a.at).toLocaleTimeString()}</td>
                <td className={`whitespace-nowrap py-1 pr-2 font-mono ${typeColor(a.event_type)}`}>{a.event_type}</td>
                <td className="py-1 pr-2">
                  <span className={`rounded border px-1 text-[10px] ${MODE_STYLE[a.mode as Mode]}`}>{a.mode}</span>
                </td>
                <td className="py-1 pr-2 text-zinc-400">{a.direction ?? ''}</td>
                <td className="py-1 text-zinc-300">{a.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
