import { useState, type FormEvent } from 'react';
import type { BoardState, Project, ProjectInput, ProviderId } from '../shared/types.ts';
import { call, useAction } from './api.ts';
import { ConnectAgents } from './ConnectAgents.tsx';
import { ImportProjects } from './ImportProjects.tsx';
import { PROVIDER_LABELS } from './format.ts';

export function Projects({ board }: { board: BoardState }) {
  const [editing, setEditing] = useState<number | 'new' | null>(board.projects.length ? null : 'new');
  const [importing, setImporting] = useState(false);
  return (
    <>
      <div className="heading">
        <h2>Projects</h2>
        <div className="buttons">
          {!importing && <button onClick={() => setImporting(true)}>Import from Claude Code</button>}
          {editing !== 'new' && <button onClick={() => setEditing('new')}>Add project</button>}
        </div>
      </div>
      {board.limited && (
        <p className="muted">This computer is limited to {board.providers.map((p) => p.label).join(' and ')} by config.json in Agent Queue's data folder.</p>
      )}
      {board.projects.length === 0 && <p className="muted">Add a git repository to start queueing tasks for it.</p>}
      {importing && <ImportProjects board={board} onClose={() => setImporting(false)} />}
      {editing === 'new' && <ProjectForm board={board} onClose={() => setEditing(null)} />}
      {board.projects.map((p) => editing === p.id
        ? <ProjectForm key={p.id} board={board} project={p} onClose={() => setEditing(null)} />
        : (
          <section className="panel" key={p.id}>
            <div className="heading">
              <h3>{p.name}</h3>
              <button onClick={() => setEditing(p.id)} aria-label={`Edit ${p.name}`}>Edit</button>
            </div>
            <dl>
              <dt>Repository</dt><dd><code>{p.repoPath}</code></dd>
              <dt>Base branch</dt><dd><code>{p.baseBranch}</code></dd>
              <dt>Setup command</dt><dd>{p.setupCommand ? <code>{p.setupCommand}</code> : 'None'}</dd>
              <dt>Check command</dt><dd>{p.checkCommand ? <code>{p.checkCommand}</code> : 'None'}</dd>
              <dt>Providers</dt>
              <dd>{p.allowedProviders.map((id) => PROVIDER_LABELS[id] + (id === p.defaultProvider ? ' (default)' : '')
                + (board.providers.some((b) => b.id === id) ? '' : ' (turned off on this computer)')).join(', ')}</dd>
              {p.autoPullRequest && <><dt>Pull requests</dt><dd>Pushed and opened when a task is done</dd></>}
            </dl>
          </section>
        ))}
      {board.projects.length > 0 && <ConnectAgents tool={board.agentTool} providers={board.providers.map((p) => p.id)} />}
    </>
  );
}

function ProjectForm({ board, project, onClose }: { board: BoardState; project?: Project; onClose: () => void }) {
  const first = board.providers[0]!.id;
  const real = board.providers.map((p) => p.id).filter((id) => id !== 'fake');
  const [form, setForm] = useState<ProjectInput>(() => {
    if (!project) {
      return {
        name: '', repoPath: '', baseBranch: 'main', setupCommand: '', checkCommand: '',
        allowedProviders: real.length ? real : [first], defaultProvider: first, autoPullRequest: false,
      };
    }
    const { id: _, ...input } = project;
    // This computer may not use everything that the project was set up with.
    const allowed = input.allowedProviders.filter((p) => board.providers.some((b) => b.id === p));
    return { ...input, allowedProviders: allowed, defaultProvider: allowed.includes(input.defaultProvider) ? input.defaultProvider : allowed[0] ?? first };
  });
  const { busy, error, run } = useAction();
  const set = (values: Partial<ProjectInput>) => setForm((f) => ({ ...f, ...values }));
  const allow = (id: ProviderId, on: boolean) => {
    const allowedProviders = board.providers.map((p) => p.id)
      .filter((p) => (p === id ? on : form.allowedProviders.includes(p)));
    set({
      allowedProviders,
      defaultProvider: allowedProviders.includes(form.defaultProvider) ? form.defaultProvider : allowedProviders[0] ?? first,
    });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const saved = await run(() => project
      ? call('PUT', `/api/projects/${project.id}`, form) : call('POST', '/api/projects', form));
    if (saved) onClose();
  };

  return (
    <form className="panel" onSubmit={submit}>
      <div className="row">
        <label className="grow">Name
          <input required value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>Base branch
          <input required value={form.baseBranch} onChange={(e) => set({ baseBranch: e.target.value })} />
        </label>
      </div>
      <label>Repository path
        <input required className="mono" placeholder="~/Documents/Github/my-project" value={form.repoPath}
          onChange={(e) => set({ repoPath: e.target.value })} />
      </label>
      <label>Setup command (runs once in each new worktree)
        <input className="mono" placeholder="npm ci" value={form.setupCommand} onChange={(e) => set({ setupCommand: e.target.value })} />
      </label>
      <label>Check command (must exit with 0 to pass)
        <input className="mono" placeholder="npm test" value={form.checkCommand} onChange={(e) => set({ checkCommand: e.target.value })} />
      </label>
      <div className="row">
        <fieldset>
          <legend>Allowed providers</legend>
          {board.providers.map((p) => (
            <label className="inline" key={p.id}>
              <input type="checkbox" checked={form.allowedProviders.includes(p.id)} onChange={(e) => allow(p.id, e.target.checked)} />
              {p.label}
            </label>
          ))}
        </fieldset>
        <label>Default provider
          <select value={form.defaultProvider} onChange={(e) => set({ defaultProvider: e.target.value as ProviderId })}>
            {form.allowedProviders.map((id) => <option key={id} value={id}>{PROVIDER_LABELS[id]}</option>)}
          </select>
        </label>
      </div>
      <div>
        <label className="inline">
          <input type="checkbox" checked={form.autoPullRequest} onChange={(e) => set({ autoPullRequest: e.target.checked })} />
          Push each finished task and open its pull request page
        </label>
        <p className="muted">Sends the branch and the prompt to GitHub without asking you first. You still create the pull request yourself.</p>
      </div>
      {error && <p className="notice bad" role="alert">{error}</p>}
      <div className="buttons">
        <button className="primary" disabled={busy || form.allowedProviders.length === 0}>{project ? 'Save' : 'Add project'}</button>
        {board.projects.length > 0 && <button type="button" onClick={onClose}>Close</button>}
      </div>
    </form>
  );
}
