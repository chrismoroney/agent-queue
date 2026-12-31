import { useEffect, useState } from 'react';
import type { BoardState, FoundProject } from '../shared/types.ts';
import { call, useAction } from './api.ts';
import { count, PROVIDER_LABELS } from './format.ts';

type Row = FoundProject & { picked: boolean; error: string };

export function ImportProjects({ board, onClose }: { board: BoardState; onClose: () => void }) {
  // Claude Code has been used in these, unless this computer may not use it.
  const ids = board.providers.map((p) => p.id);
  const provider = ids.includes('claude') ? 'claude' : ids[0]!;
  const [rows, setRows] = useState<Row[] | null>(null);
  const { busy, error, run } = useAction();
  const set = (repoPath: string, values: Partial<Row>) =>
    setRows((all) => all!.map((r) => (r.repoPath === repoPath ? { ...r, ...values } : r)));

  useEffect(() => {
    void run(async () => {
      const found = await call<FoundProject[]>('GET', '/api/projects/found');
      setRows(found.map((p) => ({ ...p, picked: false, error: '' })));
    });
  }, []);

  const picked = rows?.filter((r) => r.picked) ?? [];
  const add = () => run(async () => {
    let failed = 0;
    for (const { picked: _, error: __, ...project } of picked) {
      try {
        await call('POST', '/api/projects', { ...project, allowedProviders: [provider], defaultProvider: provider });
        setRows((all) => all!.filter((r) => r.repoPath !== project.repoPath));
      } catch (e) {
        failed++;
        set(project.repoPath, { error: (e as Error).message });
      }
    }
    if (!failed) onClose();
  });

  return (
    <section className="panel" aria-label="Import from Claude Code">
      <div className="heading">
        <h3>Repositories you have used with Claude Code</h3>
        <button onClick={onClose}>Close</button>
      </div>
      {error && <p className="notice bad" role="alert">{error}</p>}
      {!rows && !error && <p className="muted">Looking…</p>}
      {rows?.length === 0 && <p className="muted">No other repositories found. Use Add project to add one by its path.</p>}
      {rows && rows.length > 0 && (
        <>
          <p className="muted">
            Pick the ones to add. The commands are guesses from each repository's files, so check them.
            They will be allowed to use {PROVIDER_LABELS[provider]} only, which you can change later.
          </p>
          <label className="inline">
            <input type="checkbox" checked={picked.length === rows.length}
              onChange={(e) => setRows(rows.map((r) => ({ ...r, picked: e.target.checked })))} />
            Pick all {rows.length}
          </label>
          <ul className="found">
            {rows.map((r) => (
              <li key={r.repoPath}>
                <label className="inline">
                  <input type="checkbox" checked={r.picked} onChange={(e) => set(r.repoPath, { picked: e.target.checked })} />
                  <strong>{r.name}</strong>
                </label>
                <span className="muted"><code>{r.repoPath}</code> on <code>{r.baseBranch}</code></span>
                {r.picked && (
                  <div className="row">
                    <label className="grow">Setup command
                      <input className="mono" value={r.setupCommand} onChange={(e) => set(r.repoPath, { setupCommand: e.target.value })} />
                    </label>
                    <label className="grow">Check command
                      <input className="mono" value={r.checkCommand} placeholder="None: finished work is not checked"
                        onChange={(e) => set(r.repoPath, { checkCommand: e.target.value })} />
                    </label>
                  </div>
                )}
                {r.error && <p className="notice bad" role="alert">{r.error}</p>}
              </li>
            ))}
          </ul>
          <div className="buttons">
            <button className="primary" disabled={busy || picked.length === 0} onClick={add}>
              {picked.length ? `Add ${count(picked.length, 'project')}` : 'Add projects'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
