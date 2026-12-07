import { Color, Direction, JunctionView, Mode, VehicleType } from '../api';
import { useTicker } from '../hooks';

const LAMP: Record<Color, string> = {
  RED: 'bg-red-500 shadow-[0_0_10px_2px_rgba(239,68,68,0.7)]',
  YELLOW: 'bg-amber-400 shadow-[0_0_10px_2px_rgba(251,191,36,0.7)]',
  GREEN: 'bg-emerald-400 shadow-[0_0_10px_2px_rgba(52,211,153,0.7)]',
};

export const MODE_STYLE: Record<Mode, string> = {
  AUTOMATIC: 'bg-sky-900/70 text-sky-200 border-sky-700',
  MANUAL: 'bg-violet-900/70 text-violet-200 border-violet-700',
  EMERGENCY: 'bg-red-900/80 text-red-100 border-red-600 animate-pulse',
  DEGRADED: 'bg-amber-900/80 text-amber-100 border-amber-600',
};

export const VEHICLE_STYLE: Record<VehicleType, string> = {
  EMERGENCY: 'bg-red-700 text-white',
  TRUCK: 'bg-orange-700/80 text-orange-50',
  FORKLIFT: 'bg-yellow-600/80 text-yellow-50',
  EMPLOYEE_VEHICLE: 'bg-zinc-700 text-zinc-100',
};

function SignalHead({ label, color, mismatch }: { label: string; color: Color; mismatch?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-1">
      <div className={`flex flex-col gap-1 rounded-md border bg-black p-1 ${mismatch ? 'border-amber-500' : 'border-zinc-700'}`}>
        {(['RED', 'YELLOW', 'GREEN'] as Color[]).map((c) => (
          <span key={c} className={`h-3.5 w-3.5 rounded-full ${color === c ? LAMP[c] : 'bg-zinc-800'}`} />
        ))}
      </div>
      <span className={`text-[10px] uppercase tracking-wide ${mismatch ? 'text-amber-400' : 'text-zinc-500'}`}>{label}</span>
    </div>
  );
}

function Approach({ dir, j, onClear }: { dir: Direction; j: JunctionView; onClear: (id: string, t: VehicleType) => void }) {
  const q = j.queues[dir];
  const mismatch = j.desired_signals[dir] !== j.actual_signals[dir];
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex items-end gap-2">
        <SignalHead label="desired" color={j.desired_signals[dir]} />
        <SignalHead label="actual" color={j.actual_signals[dir]} mismatch={mismatch} />
      </div>
      <div className="text-center">
        <div className="text-xs font-semibold tracking-widest text-zinc-300">{dir}</div>
        <div className="font-mono text-2xl font-semibold">{q.count}</div>
      </div>
      <div className="flex max-w-[180px] flex-wrap justify-center gap-1">
        {q.vehicles.slice(0, 8).map((v) => (
          <button
            key={v.vehicle_id}
            title={`${v.vehicle_type} waiting ${v.waiting_seconds}s - click to clear`}
            onClick={() => onClear(v.vehicle_id, v.vehicle_type)}
            className={`chip hover:ring-1 hover:ring-white ${VEHICLE_STYLE[v.vehicle_type]}`}
          >
            {v.vehicle_id}
          </button>
        ))}
        {q.vehicles.length > 8 && <span className="chip bg-zinc-800">+{q.vehicles.length - 8}</span>}
      </div>
    </div>
  );
}

export function Intersection({ j, clockOffset, onClear }: { j: JunctionView; clockOffset: number; onClear: (id: string, t: VehicleType) => void }) {
  useTicker(250);
  const now = Date.now() + clockOffset;
  const remaining = Math.max(0, (Date.parse(j.phase_min_ends_at) - now) / 1000);
  const elapsed = Math.max(0, (now - Date.parse(j.phase_started_at)) / 1000);
  const ackLeft = j.pending_command ? Math.max(0, (Date.parse(j.pending_command.deadline) - now) / 1000) : null;

  const road = 'bg-zinc-800/80';
  const nsGreen = j.actual_signals.NORTH === 'GREEN';
  const ewGreen = j.actual_signals.EAST === 'GREEN';

  return (
    <div className="panel">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="panel-title !mb-0">Live intersection — {j.name}</div>
        <div className="flex items-center gap-2">
          <span className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${MODE_STYLE[j.mode]}`}>{j.mode}</span>
          <span className={`rounded-md border px-2 py-0.5 font-mono text-xs ${j.in_sync ? 'border-emerald-800 text-emerald-300' : 'border-amber-600 text-amber-300'}`}>
            {j.in_sync ? 'desired = actual' : 'desired ≠ actual'}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-[1fr_auto_1fr] grid-rows-[auto_auto_auto] items-center justify-items-center gap-3">
        <div />
        <Approach dir="NORTH" j={j} onClear={onClear} />
        <div />

        <Approach dir="WEST" j={j} onClear={onClear} />
        <div className="relative h-44 w-44">
          {/* roads */}
          <div className={`absolute left-1/2 top-0 h-full w-16 -translate-x-1/2 ${road} ${nsGreen ? 'ring-1 ring-emerald-500/50' : ''}`} />
          <div className={`absolute left-0 top-1/2 h-16 w-full -translate-y-1/2 ${road} ${ewGreen ? 'ring-1 ring-emerald-500/50' : ''}`} />
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
            <div className="font-mono text-sm font-semibold">
              {j.phase}
              {j.active_group ? ` ${j.active_group}` : ''}
            </div>
            <div className="font-mono text-[11px] text-zinc-400">
              {remaining > 0 ? `min ${remaining.toFixed(1)}s` : `${elapsed.toFixed(0)}s in phase`}
            </div>
            {j.active_emergency && <div className="mt-1 rounded bg-red-700 px-1.5 text-[10px] font-bold">EMERGENCY {j.active_emergency.direction}</div>}
          </div>
        </div>
        <Approach dir="EAST" j={j} onClear={onClear} />

        <div />
        <Approach dir="SOUTH" j={j} onClear={onClear} />
        <div />
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 text-xs md:grid-cols-4">
        <Stat label="Controller" value={j.controller_status} warn={!['ONLINE', 'AWAITING_ACK'].includes(j.controller_status)} />
        <Stat
          label="Pending command"
          value={j.pending_command ? `${j.pending_command.command_id.split('-cmd-')[1] ? '#' + j.pending_command.command_id.split('-cmd-')[1] : j.pending_command.command_id} · ${ackLeft!.toFixed(1)}s` : '—'}
          warn={ackLeft !== null && ackLeft < 1.5}
        />
        <Stat label="Score NS / EW" value={`${j.scores.NS.total} / ${j.scores.EW.total}`} />
        <Stat
          label={j.manual ? 'Manual expires' : 'Manual'}
          value={j.manual ? `${j.manual.direction} · ${Math.max(0, (Date.parse(j.manual.expires_at) - now) / 1000).toFixed(0)}s` : 'off'}
        />
      </div>
      {j.degraded_reason && (
        <div className="mt-3 rounded-md border border-amber-600 bg-amber-950/60 px-3 py-2 text-sm text-amber-200">
          <b>FAIL-SAFE:</b> {j.degraded_reason}. Signals held at ALL RED.
          {j.recovery_requested ? ' Recovery requested — waiting for controller ACK.' : ' Restore the controller, then press "Return to automatic".'}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={`rounded-md border px-2 py-1.5 ${warn ? 'border-amber-600 bg-amber-950/40' : 'border-zinc-800 bg-zinc-950/60'}`}>
      <div className="text-[10px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="font-mono text-sm">{value}</div>
    </div>
  );
}
