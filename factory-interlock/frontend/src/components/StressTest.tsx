import { useState } from 'react';
import { ApiError, JunctionView, api, newVehicleId } from '../api';

interface Row {
  label: string;
  status: string;
  ok: boolean;
  ms: number;
}

/**
 * Fires a burst of conflicting requests in the same tick (Promise.all, no awaits between them).
 * The backend's per-junction mailbox must apply them one by one without corrupting state.
 */
export function StressTest({ j }: { j: JunctionView }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [running, setRunning] = useState(false);

  async function fire() {
    setRunning(true);
    setRows(null);
    const dupId = crypto.randomUUID();
    const truck = newVehicleId('TRUCK');
    const amb = newVehicleId('EMERGENCY');
    const ghost = newVehicleId('FORKLIFT');
    const t0 = performance.now();

    const tasks: [string, () => Promise<{ status: string }>][] = [
      ['Truck arrives EAST', () => api.telemetry(j.id, 'VEHICLE_ARRIVED', truck, 'TRUCK', 'EAST')],
      ['Emergency arrives WEST', () => api.telemetry(j.id, 'VEHICLE_ARRIVED', amb, 'EMERGENCY', 'WEST')],
      ['Manual green NORTH', () => api.command(j.id, { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', ttl_seconds: 60 })],
      ['Forklift SOUTH (event A)', () => api.telemetry(j.id, 'VEHICLE_ARRIVED', newVehicleId('FORKLIFT'), 'FORKLIFT', 'SOUTH', { eventId: dupId, sequenceNo: 1 })],
      ['Same event_id again (duplicate)', () => api.telemetry(j.id, 'VEHICLE_ARRIVED', 'DUP-VEHICLE', 'FORKLIFT', 'SOUTH', { eventId: dupId, sequenceNo: 1 })],
      ['CLEARED before ARRIVED (seq 2)', () => api.telemetry(j.id, 'VEHICLE_CLEARED', ghost, 'FORKLIFT', 'NORTH', { sequenceNo: 2 })],
      ['Late ARRIVED (seq 1)', () => api.telemetry(j.id, 'VEHICLE_ARRIVED', ghost, 'FORKLIFT', 'NORTH', { sequenceNo: 1 })],
    ];

    const results = await Promise.all(
      tasks.map(async ([label, fn]) => {
        try {
          const r = await fn();
          return { label, status: r.status, ok: true, ms: Math.round(performance.now() - t0) };
        } catch (e) {
          const err = e as ApiError;
          return { label, status: `${err.status} ${err.message}`, ok: false, ms: Math.round(performance.now() - t0) };
        }
      }),
    );
    setRows(results);
    setRunning(false);
  }

  return (
    <section className="panel">
      <div className="flex items-center justify-between">
        <div className="panel-title !mb-0">Concurrent stress test</div>
        <button className="btn btn-warn" disabled={running} onClick={fire}>
          {running ? 'Firing…' : '⚡ Fire 7 events at once'}
        </button>
      </div>
      <p className="mt-2 text-xs text-zinc-500">
        Expect: the emergency wins (manual is cancelled or rejected), the duplicate is DUPLICATE, the out-of-order pair is IGNORED/STALE, and the
        signals still step through YELLOW → ALL RED.
      </p>
      {rows && (
        <table className="mt-3 w-full text-xs">
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} className="border-t border-zinc-800">
                <td className="py-1 pr-2 text-zinc-300">{r.label}</td>
                <td className={`py-1 pr-2 font-mono ${r.ok ? 'text-emerald-300' : 'text-amber-300'}`}>{r.status}</td>
                <td className="py-1 text-right font-mono text-zinc-500">{r.ms}ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
