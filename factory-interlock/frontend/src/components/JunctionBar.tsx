import { FormEvent, useState } from 'react';
import { JunctionSummary, api } from '../api';
import { Toast, useAction } from '../hooks';
import { MODE_STYLE } from './Intersection';

interface Props {
  junctions: JunctionSummary[] | null;
  selected: string | null;
  onSelect: (id: string) => void;
  onCreated: (id: string) => void;
  push: (k: Toast['kind'], t: string) => void;
}

export function JunctionBar({ junctions, selected, onSelect, onCreated, push }: Props) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ id: 'junction-b', name: 'Junction B', min: 10, max: 45 });
  const { busy, run } = useAction(push);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(
      'create',
      () => api.createJunction({ id: form.id.trim(), name: form.name.trim(), min_green_seconds: form.min, max_green_seconds: form.max }),
      (j) => `Created ${j.name}`,
    );
    if (r) {
      setOpen(false);
      onCreated(r.id);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {junctions === null && <span className="text-sm text-zinc-500">Loading junctions…</span>}
        {junctions?.map((j) => (
          <button
            key={j.id}
            onClick={() => onSelect(j.id)}
            className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition ${
              selected === j.id ? 'border-sky-500 bg-sky-950' : 'border-zinc-800 bg-zinc-900 hover:border-zinc-600'
            }`}
          >
            {j.name}
            <span className={`rounded border px-1 text-[10px] ${MODE_STYLE[j.mode]}`}>{j.mode}</span>
          </button>
        ))}
        <button className="btn" onClick={() => setOpen((o) => !o)}>
          {open ? 'Cancel' : '+ New junction'}
        </button>
      </div>
      {open && (
        <form onSubmit={submit} className="panel flex flex-wrap items-end gap-3">
          <Field label="ID (slug)">
            <input className="input w-36" value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} pattern="[a-z0-9][a-z0-9-]*" required />
          </Field>
          <Field label="Name">
            <input className="input w-40" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label="Min green (s)">
            <input type="number" min={5} max={120} className="input w-20" value={form.min} onChange={(e) => setForm({ ...form, min: Number(e.target.value) })} />
          </Field>
          <Field label="Max green (s)">
            <input type="number" min={10} max={300} className="input w-20" value={form.max} onChange={(e) => setForm({ ...form, max: Number(e.target.value) })} />
          </Field>
          <button className="btn btn-primary" disabled={busy.create}>
            {busy.create ? 'Creating…' : 'Create junction'}
          </button>
          <p className="w-full text-xs text-zinc-500">Yellow (5s) and all-red (2s) are fixed safety timings and cannot be changed per junction.</p>
        </form>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-zinc-400">
      {label}
      {children}
    </label>
  );
}
