import { displaySQL } from "../sql";
import { useMemo, useState } from "react";

import { Link } from "react-router";

export interface Span {
  project?: string;
  href?: string;
  id: string;
  parent: string;
  op: string;
  description: string;
  status: string;
  start: number;
  duration: number;
}

const ms = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const pageSize = 50;

// Input is ordered by start. Walk an explicit stack so even a chain of
// thousands of children needs no recursion in JS or in the accessibility tree.
function layout(root: Span | undefined, spans: Span[]) {
  const children = new Map<string, Span[]>();
  const ids = new Set(spans.map(s => s.id));
  const orphans: Span[] = [];
  const operations = new Map<string, {end: number; time: number}>();
  let first = 0, last = root?.duration ?? 0;
  for (const s of spans) {
    const end = s.start + s.duration;
    first = Math.min(first, s.start);
    last = Math.max(last, end);
    if (s.parent !== root?.id && !ids.has(s.parent)) orphans.push(s);
    else {
      const siblings = children.get(s.parent) ?? [];
      siblings.push(s);
      children.set(s.parent, siblings);
    }
    if (!root) continue;
    // Count each instant once per operation, inside the transaction only.
    const op = operations.get(s.op) ?? {end: 0, time: 0};
    op.time += Math.max(0, Math.min(end, root.duration) - Math.max(s.start, op.end));
    op.end = Math.max(op.end, end);
    operations.set(s.op, op);
  }
  const rows = root ? [{span: root, level: 1, note: ""}] : [];
  const seen = new Set(root ? [root.id] : []);
  function walk(span: Span, level: number, note = "") {
    const stack = [{span, level, note}];
    while (stack.length) {
      const row = stack.pop()!;
      if (seen.has(row.span.id)) continue;
      seen.add(row.span.id);
      rows.push(row);
      const next = children.get(row.span.id) ?? [];
      for (let i = next.length - 1; i >= 0; i--) stack.push({span: next[i]!, level: row.level + 1, note: ""});
    }
  }
  for (const span of orphans) walk(span, 1, root ? "Missing parent" : "");
  if (root) for (const span of children.get(root.id) ?? []) walk(span, 2);
  // Only disconnected cycles and their descendants remain. Follow parents
  // to break a cycle at a real member even when a child started earlier.
  const unvisited = new Map(spans.filter(s => !seen.has(s.id)).map(s => [s.id, s]));
  for (const span of unvisited.values()) {
    if (seen.has(span.id)) continue;
    let current = span;
    const path = new Set<string>();
    while (!path.has(current.id)) {
      path.add(current.id);
      current = unvisited.get(current.parent)!;
    }
    walk(current, 1, "Cycle");
  }
  return {rows, first, range: last - first || 1, shares: [...operations].sort((a,b) => b[1].time - a[1].time)};
}

export interface Finding {
  kind: string;
  query: string;
  source: string;
  parent: string;
  spans: string[];
  count: number;
  duration: number;
}

export function Waterfall({root, spans, findings = []}: {root?: Span; spans: Span[]; findings?: Finding[]}) {
  const {rows, first, range, shares} = useMemo(() => layout(root, spans), [root, spans]);
  const [page, setPage] = useState(0);
  const [selected, select] = useState(0);
  const active = findings[selected];
  const labels = new Map<string, string>();
  if (active) {
    labels.set(active.parent, "Parent");
    labels.set(active.source, "Source query");
    for (const id of active.spans) labels.set(id, active.kind === "slow" ? "Slow query" : active.source ? "Repeated query" : "Repeated pattern");
  }
  const positions = useMemo(() => new Map(rows.map(({span}, i) => [span.id, i])), [rows]);
  const [opPage, setOpPage] = useState(0);
  const offset = Math.min(page, Math.ceil(rows.length / pageSize) - 1) * pageSize;
  const opStart = Math.max(0, Math.min(opPage, Math.ceil(shares.length / 8) - 1)) * 8;
  return <>
    {findings.length > 0 && <section>
      <h2>Query findings</h2>
      <div className="actions">{findings.map((f,i) => <button key={i} aria-pressed={i === selected} onClick={() => {
        select(i);
        setPage(Math.floor((positions.get(f.query) ?? 0)/pageSize));
      }}>{f.kind === "slow" ? "Slow query" : `N+1 · ${f.count} repetitions`} · {ms.format(f.duration)} ms</button>)}</div>
    </section>}
    {root && shares.length > 0 && <section className="op-shares">
      <h2>Time by operation</h2>
      <p>Share of transaction duration. Overlaps count once per operation. Different operations can run together.</p>
      <ul>{shares.slice(opStart, opStart + 8).map(([op, {time}]) => <li key={op}>
        <strong>{op}</strong> {ms.format(time)} ms · {root.duration ? percent.format(time / root.duration) : "No elapsed time"}
      </li>)}</ul>
      {shares.length > 8 && <div className="actions">
        <button disabled={!opStart} onClick={() => setOpPage(opStart / 8 - 1)}>Previous operations</button>
        <button disabled={opStart + 8 >= shares.length} onClick={() => setOpPage(opStart / 8 + 1)}>Next operations</button>
      </div>}
    </section>}
    <h2>{root ? "Span waterfall" : "Trace waterfall"}</h2>
    <div className="waterfall-pages">
      <span role="status">{offset + 1}–{Math.min(offset + pageSize, rows.length)} of {rows.length} {root ? "spans" : "parts"}</span>
      {rows.length > pageSize && <nav aria-label="Span pages" className="actions">
        <button disabled={!offset} onClick={() => setPage(0)}>First page</button>
        <button disabled={!offset} onClick={() => setPage(offset / pageSize - 1)}>Previous</button>
        <button disabled={offset + pageSize >= rows.length} onClick={() => setPage(offset / pageSize + 1)}>Next</button>
        <button disabled={offset + pageSize >= rows.length} onClick={() => setPage(Math.ceil(rows.length / pageSize) - 1)}>Last page</button>
      </nav>}
    </div>
    <ol className="waterfall" aria-label="Span waterfall" start={offset + 1}>
      {rows.slice(offset, offset + pageSize).map(({span, level, note}) => <li key={span.id} className={labels.has(span.id) ? "finding" : undefined}>
        <div style={{paddingInlineStart: `${Math.min(5, level - 1) * .8}rem`}}>
          {labels.has(span.id) && <div><strong>{labels.get(span.id)}</strong></div>}
          <small>Level {level}{note && ` · ${note}`}</small> {span.project && <>{span.project} · </>}<strong>{span.op}</strong>
          <div>{span.href ? <Link to={span.href}>{span.description}</Link> : span.op.startsWith("db") ? displaySQL(span.description) : span.description === "*" ? "Description hidden" : span.description}</div>
        </div>
        <div>
          <div className="span-track" aria-hidden="true"><div style={{
            marginInlineStart: `min(${100 * (span.start - first) / range}%, calc(100% - 2px))`, width: `${100 * span.duration / range}%`,
          }} /></div>
          <div className="span-values"><span>Start {ms.format(span.start)} ms</span><span>Duration {ms.format(span.duration)} ms</span><span>Status {span.status}</span></div>
        </div>
      </li>)}
    </ol>
  </>;
}
