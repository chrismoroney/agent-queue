import { REPEATS, type Repeat } from '../shared/types.ts';
import { REPEAT_LABELS } from './format.ts';

export function RepeatField({ value, onChange }: { value: Repeat | ''; onChange: (value: Repeat | '') => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as Repeat | '')}>
      <option value="">Never</option>
      {REPEATS.map((r) => <option key={r} value={r}>{REPEAT_LABELS[r]}</option>)}
    </select>
  );
}
