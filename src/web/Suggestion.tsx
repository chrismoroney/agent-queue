import { useState, type FormEvent } from 'react';
import type { BoardState, Project, ProviderId, Task } from '../shared/types.ts';
import { call, useAction } from './api.ts';
import { fromField, PROVIDER_LABELS } from './format.ts';

/** A task that an agent suggested. The user can change it before it goes into the queue. */
export function Suggestion({ task, project, board }: { task: Task; project: Project; board: BoardState }) {
  const usable = project.allowedProviders.filter((id) => board.providers.some((p) => p.id === id));
  const [form, setForm] = useState({
    title: task.title, prompt: task.prompt, provider: usable.includes(task.provider) ? task.provider : usable[0], startAt: '',
  });
  const { busy, error, run } = useAction();
  const set = (values: Partial<typeof form>) => setForm((f) => ({ ...f, ...values }));
  const approve = (event: FormEvent) => {
    event.preventDefault();
    void run(() => call('POST', `/api/tasks/${task.id}/approve`, { ...form, startAt: fromField(form.startAt) }));
  };
  const dismiss = () => run(async () => {
    await call('POST', `/api/tasks/${task.id}/dismiss`);
    location.hash = '#/';
  });
  return (
    <form className="panel" onSubmit={approve}>
      <p className="muted">An agent wrote this. Read all of it before you approve, because it will run unattended in {project.name}.</p>
      <label>Title<input required maxLength={200} value={form.title} onChange={(e) => set({ title: e.target.value })} /></label>
      <label>Prompt<textarea required rows={12} value={form.prompt} onChange={(e) => set({ prompt: e.target.value })} /></label>
      <div className="row">
        <label>Provider
          <select value={form.provider} onChange={(e) => set({ provider: e.target.value as ProviderId })}>
            {usable.map((id) => <option key={id} value={id}>{PROVIDER_LABELS[id]}</option>)}
          </select>
        </label>
        <label>Start at (optional)
          <input type="datetime-local" value={form.startAt} onChange={(e) => set({ startAt: e.target.value })} />
        </label>
      </div>
      {task.dependsOn && <p className="muted">It builds on <a href={`#/task/${task.dependsOn}`}>task {task.dependsOn}</a> and waits until that is done.</p>}
      {error && <p className="notice bad" role="alert">{error}</p>}
      <div className="buttons">
        <button className="primary" disabled={busy || !form.provider}>{form.startAt ? 'Approve and schedule' : 'Approve'}</button>
        <button type="button" className="danger" disabled={busy} onClick={dismiss}>Dismiss</button>
      </div>
    </form>
  );
}
