import { useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Run } from '../shared/types.ts';

// An agent wrote this, perhaps after reading text by someone else. A picture would contact
// another site as soon as the page opens, and links to files on this computer go nowhere.
const components: Components = {
  img: ({ alt, src }) => <code>{alt || String(src ?? 'picture')}</code>,
  a: ({ href, children }) => (/^https?:\/\//i.test(href ?? '')
    ? <a href={href} target="_blank" rel="noreferrer" title={href}>{children}</a> : <code title={href}>{children}</code>),
  table: ({ children }) => <div className="scroll"><table>{children}</table></div>,
  // The page has its own headings above these.
  h1: 'h4', h2: 'h4', h3: 'h5', h4: 'h5', h5: 'h6',
};

const Answer = ({ text }: { text: string }) => (
  <div className="panel markdown"><Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown></div>
);

export function Output({ runs, active }: { runs: Run[]; active: boolean }) {
  const [copied, setCopied] = useState('');
  const answers = runs.map((run, i) => ({ id: run.id, number: i + 1, text: run.output })).filter((a) => a.text).reverse();
  const [latest, ...earlier] = answers;
  if (!latest) return null;
  const copy = () => navigator.clipboard.writeText(latest.text).then(() => setCopied(latest.text), () => setCopied(''));
  return (
    <section className="output" aria-label="Output">
      <div className="heading">
        <h3>Output{runs.length > 1 && <span className="muted"> from run {latest.number}{active && ', while another run is in progress'}</span>}</h3>
        <button onClick={copy}>{copied === latest.text ? 'Copied' : 'Copy'}</button>
      </div>
      <Answer text={latest.text} />
      {earlier.length > 0 && (
        <details>
          <summary>Earlier output</summary>
          {earlier.map((a) => <div key={a.id}><p className="muted">Run {a.number}</p><Answer text={a.text} /></div>)}
        </details>
      )}
    </section>
  );
}
