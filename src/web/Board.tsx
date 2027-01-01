import { useState, type CSSProperties, type FormEvent } from 'react';
import type { BoardState, BoardTask, DiffSummary, ProviderId, Repeat } from '../shared/types.ts';
import { RepeatField } from './RepeatField.tsx';
import { call, useAction } from './api.ts';
import { count, fromField, PROVIDER_LABELS, REPEAT_LABELS, startsLater, startText, STATUSES } from './format.ts';

export function Board({ board }: { board: BoardState }) {
  const [project, setProject] = useState(0);
  const [provider, setProvider] = useState<ProviderId | ''>('');
  const [showArchived, setShowArchived] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const { busy, error, run } = useAction();
  const tasks = board.tasks.filter((t) =>
    (showArchived || !t.archivedAt) && (!project || t.projectId === project) && (!provider || t.provider === provider));
  const merged = tasks.filter((t) => t.mergedAt && !t.archivedAt && t.status !== 'queued');
  const checkMerges = () => run(async () => {
    setNotes([]);
    const { problems, found } = await call<{ problems: string[]; found: number }>('POST', '/api/merges/check');
    if (found) setNotes([`Found ${count(found, 'newly merged task')}.`]);
    else if (!problems.length) setNotes(['Checked. No newly merged tasks.']);
  });
  const archiveMerged = () => run(async () => {
    setNotes([]);
    for (const task of merged) {
      const { note } = await call<{ note: string }>('POST', `/api/tasks/${task.id}/archive`, { archived: true });
      if (note) setNotes((n) => [...n, note]);
    }
  });
  const columns = STATUSES.filter((s) => s.id !== 'suggested' || tasks.some((t) => t.status === s.id));
  const projectName = (id: number) => board.projects.find((p) => p.id === id)?.name ?? '';

  return (
    <>
      <QuickAdd board={board} />
      <div className="filters">
        <label className="inline">Project
          <select value={project} onChange={(e) => setProject(Number(e.target.value))}>
            <option value={0}>All projects</option>
            {board.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="inline">Provider
          <select value={provider} onChange={(e) => setProvider(e.target.value as ProviderId | '')}>
            <option value="">All providers</option>
            {board.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label className="inline">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          Show archived
        </label>
        <button disabled={busy} onClick={checkMerges}>Check for merges</button>
        {merged.length > 0 && (
          <button disabled={busy} onClick={archiveMerged} title="Hides them and removes their worktree folders. Branches stay.">
            Archive {count(merged.length, 'merged task')}
          </button>
        )}
      </div>
      {error && <p className="notice bad" role="alert">{error}</p>}
      {board.mergeProblems.map((problem) => (
        <p className="notice warn" role="status" key={problem}><span>Could not check GitHub for merges. {problem}</span></p>
      ))}
      {notes.map((note) => <p className="muted" role="status" key={note}>{note}</p>)}
      <div className="board" style={{ '--columns': columns.length } as CSSProperties}>
        {columns.map(({ id, label }) => {
          let column = tasks.filter((t) => t.status === id);
          // Queued tasks stay in the order they will run, with scheduled ones after them. The rest show the latest first.
          if (id === 'queued') column = column.sort((a, b) => (startsLater(a) ?? 0) - (startsLater(b) ?? 0));
          else column = column.sort((a, b) => b.updatedAt - a.updatedAt);
          return (
            <section key={id} className={`column ${id}`} aria-label={label}>
              <h2><span className="dot" />{label}<span className="count">{column.length}</span></h2>
              {column.map((t) => <Card key={t.id} task={t} project={projectName(t.projectId)} />)}
            </section>
          );
        })}
      </div>
    </>
  );
}

function Card({ task, project }: { task: BoardTask; project: string }) {
  const later = startsLater(task);
  const note = later ? startText(later) : task.waitingFor || task.statusReason;
  const diff = task.status !== 'queued' && task.lastRun?.diffSummary;
  return (
    <a className="card" href={`#/task/${task.id}`}>
      <span className="title">{task.title}</span>
      {(task.mergedAt || task.archivedAt || task.repeat) && (
        <span className="tags">
          {task.repeat && <span className="tag">{REPEAT_LABELS[task.repeat]}</span>}
          {task.mergedAt && <span className="tag merged">Merged</span>}
          {task.archivedAt && <span className="tag">Archived</span>}
        </span>
      )}
      <span className="muted">#{task.id} · {project} · {PROVIDER_LABELS[task.provider]}</span>
      {(task.priority !== 0 || task.independent) && (
        <span className="muted">
          {[task.priority !== 0 && `Priority ${task.priority}`, task.independent && 'Independent'].filter(Boolean).join(' · ')}
        </span>
      )}
      {note && <span className="note">{note}</span>}
      {diff && diff.files > 0 && <span className="muted"><DiffCount diff={diff} /></span>}
    </a>
  );
}

export function DiffCount({ diff }: { diff: DiffSummary }) {
  return <>{count(diff.files, 'file')} <b className="add">+{diff.insertions}</b> <b className="del">−{diff.deletions}</b></>;
}

const EMPTY = { title: '', prompt: '', dependsOn: 0, independent: false, priority: 0, timeLimitMinutes: 60, startAt: '', repeat: '' as Repeat | '' };

function QuickAdd({ board }: { board: BoardState }) {
  const [form, setForm] = useState(EMPTY);
  const [projectId, setProjectId] = useState(board.projects[0]!.id);
  const [chosen, setChosen] = useState<ProviderId | ''>('');
  const { busy, error, run } = useAction();
  const set = (values: Partial<typeof EMPTY>) => setForm((f) => ({ ...f, ...values }));

  const project = board.projects.find((p) => p.id === projectId) ?? board.projects[0]!;
  const usable = project.allowedProviders.filter((id) => board.providers.some((p) => p.id === id));
  const provider = [chosen, project.defaultProvider].find((id) => id && usable.includes(id)) || usable[0];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const added = await run(() => call('POST', '/api/tasks', {
      ...form, project: project.id, provider, dependsOn: form.dependsOn || null, startAt: fromField(form.startAt),
      repeat: (form.startAt && form.repeat) || null,
    }));
    if (added) setForm((f) => ({ ...EMPTY, timeLimitMinutes: f.timeLimitMinutes }));
  };

  return (
    <form className="panel" onSubmit={submit}>
      <div className="row">
        <label>Project
          <select value={project.id} onChange={(e) => { setProjectId(Number(e.target.value)); set({ dependsOn: 0 }); }}>
            {board.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Provider
          <select value={provider} onChange={(e) => setChosen(e.target.value as ProviderId)}>
            {usable.map((p) => <option key={p} value={p}>{PROVIDER_LABELS[p]}</option>)}
          </select>
        </label>
        <label className="grow">Title (optional)
          <input value={form.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
        </label>
      </div>
      <label>Prompt
        <textarea
          required rows={3} value={form.prompt} onChange={(e) => set({ prompt: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form!.requestSubmit(); }}
        />
      </label>
      <div className="row">
        <label>Start at (optional)
          <input type="datetime-local" value={form.startAt} onChange={(e) => set({ startAt: e.target.value })} />
        </label>
        {form.startAt && <label>Repeat<RepeatField value={form.repeat} onChange={(repeat) => set({ repeat })} /></label>}
      </div>
      <details>
        <summary>Order and limits</summary>
        <div className="row">
          <label className="grow">Depends on
            <select value={form.dependsOn} onChange={(e) => set({ dependsOn: Number(e.target.value) })}>
              <option value={0}>Nothing: start from {project.baseBranch}</option>
              {board.tasks.filter((t) => t.projectId === project.id && !t.archivedAt && t.status !== 'suggested').sort((a, b) => b.id - a.id)
                .map((t) => <option key={t.id} value={t.id}>#{t.id} {t.title}</option>)}
            </select>
          </label>
          <label>Priority (higher runs first)
            <input type="number" required min={-1000} max={1000} value={form.priority}
              onChange={(e) => set({ priority: e.target.valueAsNumber || 0 })} />
          </label>
          <label>Time limit (minutes)
            <input type="number" required min={1} max={1440} value={form.timeLimitMinutes || ''}
              onChange={(e) => set({ timeLimitMinutes: e.target.valueAsNumber || 0 })} />
          </label>
        </div>
        <label className="inline">
          <input type="checkbox" checked={form.independent} onChange={(e) => set({ independent: e.target.checked })} />
          Independent: may run alongside other tasks in this project
        </label>
      </details>
      {!provider && <p className="notice warn"><span>{project.name} allows no provider that this computer may use. Edit it on the Projects page.</span></p>}
      {error && <p className="notice bad" role="alert">{error}</p>}
      <button className="primary" disabled={busy || !provider}>{form.startAt ? 'Schedule task' : 'Add task'}</button>
    </form>
  );
}
