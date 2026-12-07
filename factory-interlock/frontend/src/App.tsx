import { useEffect, useState } from 'react';
import { VehicleType, api } from './api';
import { AuditLog } from './components/AuditLog';
import { ControlPanel } from './components/ControlPanel';
import { Intersection } from './components/Intersection';
import { JunctionBar } from './components/JunctionBar';
import { StressTest } from './components/StressTest';
import { useAction, useLiveJunction, usePoll, useToasts } from './hooks';

export default function App() {
  const { toasts, push } = useToasts();
  const junctions = usePoll(() => api.listJunctions(), 3000, []);
  const [selected, setSelected] = useState<string | null>(() => localStorage.getItem('junction'));
  const { data: j, connected, clockOffset } = useLiveJunction(selected);
  const { run } = useAction(push);

  // Pick the first junction if none (or an unknown one) is selected.
  useEffect(() => {
    const list = junctions.data;
    if (list?.length && !list.some((x) => x.id === selected)) setSelected(list[0].id);
  }, [junctions.data, selected]);

  useEffect(() => {
    try {
      if (selected) localStorage.setItem('junction', selected);
    } catch {
      /* storage unavailable */
    }
  }, [selected]);

  const backendDown = !!junctions.error || (!!selected && !connected && !junctions.loading);
  const clearVehicle = (id: string, t: VehicleType) => run(`clear-${id}`, () => api.telemetry(j!.id, 'VEHICLE_CLEARED', id, t));

  return (
    <div className="mx-auto max-w-[1400px] px-4 py-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Bay Interlock Operator Console</h1>
          <p className="text-xs text-zinc-500">Factory floor traffic: junction signals, telemetry and controller health</p>
        </div>
        <span className={`flex items-center gap-2 text-xs ${connected ? 'text-emerald-300' : 'text-amber-300'}`}>
          <span className={`h-2 w-2 rounded-full ${connected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'}`} />
          {connected ? 'Live (SSE)' : 'Connecting…'}
        </span>
      </header>

      {backendDown && (
        <div className="mb-4 rounded-lg border border-red-700 bg-red-950/70 px-4 py-3 text-sm text-red-200">
          <b>Backend unreachable.</b> Showing the last known state; controls may fail. Reconnecting automatically…
        </div>
      )}

      <div className="mb-4">
        <JunctionBar junctions={junctions.data} selected={selected} onSelect={setSelected} onCreated={(id) => (junctions.refresh(), setSelected(id))} push={push} />
      </div>

      {!j ? (
        <div className="panel animate-pulse py-16 text-center text-zinc-500">{selected ? 'Loading junction state…' : 'No junction selected'}</div>
      ) : (
        <div className={`grid gap-4 lg:grid-cols-[1fr_380px] ${backendDown ? 'opacity-60' : ''}`}>
          <div className="flex flex-col gap-4">
            <Intersection j={j} clockOffset={clockOffset} onClear={clearVehicle} />
            <AuditLog junctionId={j.id} />
          </div>
          <div className="flex flex-col gap-4">
            <StressTest j={j} />
            <ControlPanel j={j} push={push} />
          </div>
        </div>
      )}

      <div className="fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`rounded-lg border px-3 py-2 text-sm shadow-lg ${
              t.kind === 'error' ? 'border-red-700 bg-red-950 text-red-100' : t.kind === 'ok' ? 'border-emerald-700 bg-emerald-950 text-emerald-100' : 'border-zinc-700 bg-zinc-900'
            }`}
          >
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
