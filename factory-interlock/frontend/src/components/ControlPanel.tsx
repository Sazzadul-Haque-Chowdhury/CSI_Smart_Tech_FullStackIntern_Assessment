import { useState } from 'react';
import { DIRECTIONS, Direction, JunctionView, SimBehavior, VEHICLE_TYPES, VehicleType, api, newVehicleId } from '../api';
import { Toast, useAction, usePoll } from '../hooks';

interface Props {
  j: JunctionView;
  push: (k: Toast['kind'], t: string) => void;
}

export function ControlPanel({ j, push }: Props) {
  const { busy, run } = useAction(push);
  const [dir, setDir] = useState<Direction>('NORTH');
  const [vtype, setVtype] = useState<VehicleType>('TRUCK');
  const [ttl, setTtl] = useState(60);
  const sim = usePoll(() => api.controllerStatus(j.id), 1500, [j.id]);

  const transitioning = j.phase !== 'GREEN' || !!j.pending_command;
  const manualBlocked =
    j.mode === 'EMERGENCY' ? 'Emergency in progress' : j.mode === 'DEGRADED' ? 'Junction in fail-safe' : transitioning ? 'Transition in progress' : null;

  const arrive = (type: VehicleType, d: Direction) =>
    run(`arrive-${type}-${d}`, () => api.telemetry(j.id, 'VEHICLE_ARRIVED', newVehicleId(type), type, d), (r) =>
      r.status === 'APPLIED' ? null : `${r.status}: ${r.message}`,
    );

  const clearOldest = (d: Direction) => {
    const v = j.queues[d].vehicles[0];
    if (!v) return;
    run(`clear-${d}`, () => api.telemetry(j.id, 'VEHICLE_CLEARED', v.vehicle_id, v.vehicle_type, d));
  };

  const setBehavior = (b: SimBehavior) =>
    run(`sim-${b}`, () => api.setSimulation(j.id, b), () => `Controller simulation: ${b}`).then(() => sim.refresh());

  return (
    <div className="flex flex-col gap-4">
      {/* --- Vehicle simulation --- */}
      <section className="panel">
        <div className="panel-title">Vehicle telemetry</div>
        <div className="mb-2 grid grid-cols-4 gap-1">
          {DIRECTIONS.map((d) => (
            <button key={d} onClick={() => setDir(d)} className={`btn !px-1 text-xs ${dir === d ? '!border-sky-500 !bg-sky-900' : ''}`}>
              {d}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <select className="input flex-1" value={vtype} onChange={(e) => setVtype(e.target.value as VehicleType)}>
            {VEHICLE_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <button className="btn btn-primary" disabled={busy[`arrive-${vtype}-${dir}`]} onClick={() => arrive(vtype, dir)}>
            Arrive
          </button>
          <button className="btn" disabled={!j.queues[dir].count || busy[`clear-${dir}`]} onClick={() => clearOldest(dir)}>
            Clear oldest
          </button>
        </div>
        <p className="mt-2 text-xs text-zinc-500">Tip: click a vehicle chip on the intersection to clear that vehicle.</p>
      </section>

      {/* --- Emergency --- */}
      <section className="panel">
        <div className="panel-title">Emergency vehicle</div>
        <div className="grid grid-cols-4 gap-1">
          {DIRECTIONS.map((d) => (
            <button key={d} className="btn btn-danger !px-1 text-xs" disabled={busy[`arrive-EMERGENCY-${d}`]} onClick={() => arrive('EMERGENCY', d)}>
              {d}
            </button>
          ))}
        </div>
      </section>

      {/* --- Manual override --- */}
      <section className="panel">
        <div className="panel-title">Manual override</div>
        <div className="grid grid-cols-4 gap-1">
          {DIRECTIONS.map((d) => (
            <button
              key={d}
              className={`btn !px-1 text-xs ${j.manual?.direction === d ? '!border-violet-400 !bg-violet-900' : ''}`}
              disabled={!!manualBlocked || busy.manual}
              title={manualBlocked ?? `Request GREEN for ${d}`}
              onClick={() =>
                run('manual', () => api.command(j.id, { type: 'MANUAL_GREEN_REQUEST', direction: d, ttl_seconds: ttl }), (r) => r.message)
              }
            >
              {d}
            </button>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-2">
          <label className="text-xs text-zinc-400">TTL</label>
          <input type="number" min={10} max={3600} className="input w-20" value={ttl} onChange={(e) => setTtl(Number(e.target.value))} />
          <span className="text-xs text-zinc-500">s</span>
          <button
            className="btn ml-auto"
            disabled={busy.auto || !['MANUAL', 'DEGRADED'].includes(j.mode)}
            onClick={() => run('auto', () => api.command(j.id, { type: 'RETURN_TO_AUTOMATIC' }), (r) => r.message)}
          >
            {busy.auto ? 'Sending…' : 'Return to automatic'}
          </button>
        </div>
        {manualBlocked && <p className="mt-2 text-xs text-zinc-500">Manual requests disabled: {manualBlocked.toLowerCase()}.</p>}
      </section>

      {/* --- Controller --- */}
      <section className="panel">
        <div className="panel-title">Signal controller (PLC simulator)</div>
        <div className="mb-1 text-xs text-zinc-500">Behaviour for every command</div>
        <div className="grid grid-cols-4 gap-1">
          {(['AUTO_ACK', 'MANUAL', 'NACK', 'OFFLINE'] as SimBehavior[]).map((b) => (
            <button
              key={b}
              className={`btn !px-1 text-xs ${sim.data?.behavior === b ? '!border-emerald-500 !bg-emerald-900' : ''}`}
              disabled={busy[`sim-${b}`]}
              onClick={() => setBehavior(b)}
            >
              {b}
            </button>
          ))}
        </div>
        <div className="mb-1 mt-3 text-xs text-zinc-500">
          Answer the latest command once {sim.data?.last_command ? <span className="font-mono">({sim.data.last_command.command_id.split('-cmd-')[1] ? '#' + sim.data.last_command.command_id.split('-cmd-')[1] : ''} {sim.data.last_command.answered ?? 'unanswered'})</span> : null}
        </div>
        <div className="grid grid-cols-4 gap-1">
          <button className="btn !px-1 text-xs" disabled={busy.ack} onClick={() => run('ack', () => api.controllerAck(j.id, 'ACK'))}>ACK</button>
          <button className="btn !px-1 text-xs" disabled={busy.ack} onClick={() => run('ack', () => api.controllerAck(j.id, 'NACK'))}>NACK</button>
          <button className="btn !px-1 text-xs" disabled={busy.ack} onClick={() => run('ack', () => api.controllerAck(j.id, 'OFFLINE'))}>OFFLINE</button>
          <button
            className="btn !px-1 text-xs"
            title={`ACK after ${(j.config.ackTimeoutMs + 2000) / 1000}s: arrives after the timeout`}
            disabled={busy.ack}
            onClick={() => run('ack', () => api.controllerAck(j.id, 'ACK', j.config.ackTimeoutMs + 2000), () => 'Late ACK scheduled')}
          >
            Late ACK
          </button>
        </div>
        <p className="mt-2 text-xs text-zinc-500">Set MANUAL to hold commands, then answer them here. NACK/OFFLINE/timeout → DEGRADED.</p>
      </section>
    </div>
  );
}
