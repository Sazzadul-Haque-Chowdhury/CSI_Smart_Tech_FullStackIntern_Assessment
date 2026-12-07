import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, JunctionView, api } from './api';

/**
 * Live junction state over Server-Sent Events. EventSource reconnects on its own,
 * so a backend restart shows an "offline" banner and then recovers without a reload.
 */
export function useLiveJunction(junctionId: string | null) {
  const [data, setData] = useState<JunctionView | null>(null);
  const [connected, setConnected] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);

  useEffect(() => {
    if (!junctionId) return;
    setData(null);
    setConnected(false);
    const es = new EventSource(`/api/junctions/${junctionId}/stream`);
    es.onopen = () => setConnected(true);
    es.onmessage = (e) => {
      const view: JunctionView = JSON.parse(e.data);
      setData(view);
      setConnected(true);
      setClockOffset(Date.parse(view.server_time) - Date.now());
    };
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [junctionId]);

  return { data, connected, clockOffset };
}

/** Re-render every `ms` (for countdowns). */
export function useTicker(ms = 250) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export interface Toast {
  id: number;
  kind: 'ok' | 'error' | 'info';
  text: string;
}

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = nextId.current++;
    setToasts((t) => [...t.slice(-4), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  return { toasts, push };
}

/**
 * Wraps an API call: tracks in-flight state per action key (to disable buttons)
 * and reports server errors as toasts.
 */
export function useAction(push: (k: Toast['kind'], t: string) => void) {
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<T>, okText?: (r: T) => string | null): Promise<T | undefined> => {
      setBusy((b) => ({ ...b, [key]: true }));
      try {
        const r = await fn();
        const msg = okText?.(r);
        if (msg) push('ok', msg);
        return r;
      } catch (e) {
        const err = e as ApiError;
        push('error', err.status === 409 ? `Rejected: ${err.message}` : err.message);
      } finally {
        setBusy((b) => ({ ...b, [key]: false }));
      }
    },
    [push],
  );
  return { busy, run };
}

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const refresh = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    setLoading(true);
    refresh();
    const t = setInterval(refresh, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading, refresh };
}

export { api };
