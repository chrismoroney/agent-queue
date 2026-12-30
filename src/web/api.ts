import { useEffect, useState } from 'react';
import type { BoardState } from '../shared/types.ts';

export async function call<T>(method: string, url: string, body?: object): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  }).catch(() => { throw new Error('Cannot reach the Agent Queue server.'); });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data as T;
}

/** The board, refreshed whenever the server says something changed. */
export function useBoard() {
  const [board, setBoard] = useState<BoardState | null>(null);
  const [connected, setConnected] = useState(true);
  useEffect(() => {
    let newest = 0;
    const load = async () => {
      const request = ++newest;
      const state = await call<BoardState>('GET', '/api/state').catch(() => null);
      if (state && request === newest) setBoard(state);
    };
    const events = new EventSource('/api/events');
    events.onopen = () => { setConnected(true); void load(); };
    events.onerror = () => setConnected(false);
    events.addEventListener('change', load);
    return () => events.close();
  }, []);
  return { board, connected };
}

/** Runs an action, tracking whether it is busy and what went wrong. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await action(); return true; }
    catch (e) { setError((e as Error).message); return false; }
    finally { setBusy(false); }
  };
  return { busy, error, run };
}
