'use client';

/**
 * Renders one stored structured tool result (lib/chat/tool-result) as
 * readable structure: objects as key/value rows, arrays as lists, strings
 * that are web addresses as links. The payload is untrusted data from an
 * external system: it is rendered as text through React (never as markup),
 * and only http/https strings become links — any other scheme stays plain
 * text. Nesting and breadth are capped so a pathological payload cannot
 * blow up the conversation layout; deeper values fall back to compact JSON
 * text.
 */

import { useT } from '@/i18n/provider';
import type { ToolResultData } from '@/lib/chat/tool-result';
import s from './chat.module.css';

const MAX_DEPTH = 3;
const MAX_ENTRIES = 50;

function webUrl(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? value : null;
  } catch { return null; }
}

function Value({ value, depth }: { value: unknown; depth: number }) {
  const t = useT();
  if (value === null || value === undefined) return <>—</>;
  if (typeof value === 'string') {
    const href = webUrl(value);
    return href
      ? <a href={href} target="_blank" rel="noreferrer">{value}</a>
      : <>{value}</>;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return <>{String(value)}</>;
  if (depth >= MAX_DEPTH) return <code lang="en">{JSON.stringify(value)}</code>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <>—</>;
    const shown = value.slice(0, MAX_ENTRIES);
    return (
      <ul className={s.toolDataList}>
        {shown.map((item, i) => <li key={i}><Value value={item} depth={depth + 1} /></li>)}
        {value.length > shown.length && <li>{t('chat.result.more', { count: value.length - shown.length })}</li>}
      </ul>
    );
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return <>—</>;
    const shown = entries.slice(0, MAX_ENTRIES);
    return (
      <>
        <dl className={s.toolDataDl}>
          {shown.map(([k, v]) => (
            <div key={k} className={s.toolDataRow}>
              <dt>{k}</dt>
              <dd><Value value={v} depth={depth + 1} /></dd>
            </div>
          ))}
        </dl>
        {entries.length > shown.length && <p className={s.toolDataNote}>{t('chat.result.more', { count: entries.length - shown.length })}</p>}
      </>
    );
  }
  return <>{String(value)}</>;
}

/** The structured payload of one tool result, plus the truncation note when the stored value was cut down. */
export function ToolResultDataView({ result }: { result: ToolResultData }) {
  const t = useT();
  return (
    <>
      {result.kind === 'text'
        ? <pre className={s.toolDataPre}>{typeof result.data === 'string' ? result.data : ''}</pre>
        : <Value value={result.data} depth={0} />}
      {result.truncated && <p className={s.toolDataNote}>{t('chat.result.truncated')}</p>}
    </>
  );
}
