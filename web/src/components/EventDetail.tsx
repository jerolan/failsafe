import { LogList } from "../pages/Logs";
import { Link } from "react-router";
import { usePreferences } from "../preferences";
import { type ReactNode, useId, useState } from "react";
import type { Breadcrumb, Event, Exception, Field, Frame, HttpRequest } from "../api";

// Data from an event is always text here. Never use it as HTML or as a link.
export function EventDetail({ event }: { event: Event }) {
  const { format } = usePreferences();
  const exceptions = event.exceptions ?? [];
  const named = exceptions.some(({ type, value }) => type || value);
  const about = [
    { key: "Occurred", value: event.timestamp ? format(event.timestamp) : "" },
    { key: "Level", value: event.level },
    { key: "Platform", value: event.platform },
    { key: "SDK", value: event.sdk },
  ].filter(({ value }) => value);
  return (
    <div className="event">
      <div>
        {event.message && (
          <Section title="Message">
            <p className="message">{event.message}</p>
          </Section>
        )}
        {exceptions.length > 0 && (
          <Section title={named ? "Exception" : "Stack trace"}>
            {exceptions.map((exception, i) => (
              <ExceptionDetail key={i} exception={exception} cause={i > 0} />
            ))}
          </Section>
        )}
        <FieldSection title="Content Security Policy" fields={event.csp?.map(({ key, value }) => ({
          key: key.replaceAll("_", " ").replace(/^./, c => c.toUpperCase()).replace(/uri$/, "URI"), value,
        })) ?? null} />
        {event.request && <RequestDetail request={event.request} />}
        {event.breadcrumbs && (
          <Section title="Breadcrumbs">
            <ol className="crumbs">
              {event.breadcrumbs.map((crumb, i) => (
                <Crumb key={i} crumb={crumb} />
              ))}
            </ol>
          </Section>
        )}
        {event.trace && <Section title="Logs in this trace"><LogList query={`trace=${event.trace}`} embedded /></Section>}
        <FieldSection title="Additional data" fields={event.extra} />
        {event.packages && (
          <details>
            <summary>Packages ({event.packages.length})</summary>
            <Fields fields={event.packages} />
          </details>
        )}
      </div>
      <div>
        {event.trace && <p><Link to={`/traces/${event.trace}`}>View trace</Link></p>}
        {event.transactions?.length && <Section title="Transactions in this trace">
          {event.transactions.slice(0,100).map(t => <p key={`${t.slug}:${t.id}`}><Link to={`/performance/${t.slug}/${t.id}`}>{t.slug} · {t.title}</Link></p>)}
          {event.transactions.length > 100 && <p>Showing the first 100 transactions.</p>}
        </Section>}
        <FieldSection title="Tags" fields={event.tags} />
        <FieldSection title="User" fields={event.user} />
        <FieldSection title="Event" fields={about} />
        {event.contexts?.map(({ name, fields }) => (
          <FieldSection key={name} title={name} fields={fields} />
        ))}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

function FieldSection({ title, fields }: { title: string; fields: Field[] | null }) {
  if (!fields?.length) return null;
  return (
    <Section title={title}>
      <Fields fields={fields} />
    </Section>
  );
}

function Fields({ fields }: { fields: Field[] }) {
  return (
    <table className="fields">
      <tbody>
        {fields.map(({ key, value }, i) => (
          <tr key={i}>
            <th scope="row">{key}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ExceptionDetail({ exception, cause }: { exception: Exception; cause: boolean }) {
  const original = exception.frames ?? [];
  const frames = usePreferences().stacktraceOrder === 1 ? [...original].reverse() : original;
  const application = frames.filter(({ in_app }) => in_app);
  const libraries = frames.length - application.length;
  const [all, setAll] = useState(application.length === 0);
  // The most recent call of the application is where a developer starts.
  const start = application[0] ?? frames[0];
  const title = [exception.type, exception.value].filter(Boolean).join(": ");
  // Many frames of one file have the same problem.
  const problems = [...new Set(frames.map(({ problem }) => problem).filter(Boolean))];
  return (
    <article>
      {title && <h3>{title}</h3>}
      <p className="facts">
        {cause && <span>Cause of the exception above</span>}
        {exception.handled !== null && <span>{exception.handled ? "Handled" : "Unhandled"}</span>}
        {exception.mechanism && <span>Mechanism: {exception.mechanism}</span>}
      </p>
      {problems.length > 0 && (
        <div className="problems" role="note" aria-label="Source map problems">
          <strong>Some frames do not show the source code</strong>
          <ul>
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      )}
      {frames.length > 0 && (
        <ol className="frames">
          {(all ? frames : application).map((frame) => (
            <FrameDetail key={frames.indexOf(frame)} frame={frame} open={frame === start} />
          ))}
        </ol>
      )}
      {application.length > 0 && libraries > 0 && (
        <button onClick={() => setAll(!all)}>{all ? "Hide library frames" : `Show ${libraries} library ${libraries === 1 ? "frame" : "frames"}`}</button>
      )}
    </article>
  );
}

function FrameDetail({ frame, open }: { frame: Frame; open: boolean }) {
  const file = frame.file || frame.path || frame.module || "Unknown file";
  const line = frame.line ? `:${frame.line}${frame.column ? `:${frame.column}` : ""}` : "";
  const title = (
    <>
      <code title={frame.path || undefined}>
        {frame.source_url ? (
          <a href={frame.source_url} target="_blank" rel="noreferrer" title="Open in repository">{file}{line}</a>
        ) : file + line}
      </code>
      {frame.function && (
        <>
          {" in "}
          <code>{frame.function}</code>
        </>
      )}
      {!frame.in_app && <small> Library</small>}
      {frame.generated && <small className="generated">From {frame.generated}</small>}
    </>
  );
  const kind = frame.in_app ? undefined : "library";
  if (!frame.code && !frame.vars) {
    return (
      <li className={kind}>
        <div className="frame">{title}</div>
      </li>
    );
  }
  const before = frame.before ?? [];
  const number = (offset: number) => (frame.line ? frame.line + offset : undefined);
  return (
    <li className={kind}>
      <details open={open}>
        <summary>{title}</summary>
        {frame.code && (
          <pre className="source" tabIndex={0} aria-label="Source code">
            {before.map((code, i) => (
              <span key={i} data-line={number(i - before.length)}>
                {code}
              </span>
            ))}
            <mark data-line={number(0)}>{frame.code}</mark>
            {frame.after?.map((code, i) => (
              <span key={i} data-line={number(i + 1)}>
                {code}
              </span>
            ))}
          </pre>
        )}
        {frame.vars && <Fields fields={frame.vars} />}
      </details>
    </li>
  );
}

function Crumb({ crumb }: { crumb: Breadcrumb }) {
  const { format } = usePreferences();
  return (
    <li>
      <small>{crumb.category || crumb.type || "default"}</small>
      <p>
        {crumb.level && crumb.level !== "info" && (
          <span className="level" data-level={crumb.level}>
            {crumb.level}{" "}
          </span>
        )}
        {crumb.message}
      </p>
      {crumb.timestamp && (
        <time dateTime={crumb.timestamp} title={format(crumb.timestamp)}>
          <small>{format(crumb.timestamp, "time")}</small>
        </time>
      )}
      {crumb.data && <Fields fields={crumb.data} />}
    </li>
  );
}

function RequestDetail({ request }: { request: HttpRequest }) {
  const groups = [
    ["Query", request.query],
    ["Headers", request.headers],
    ["Cookies", request.cookies],
    ["Environment", request.env],
  ] as const;
  return (
    <Section title="Request">
      <p className="message">
        <strong>{request.method}</strong> <code>{request.url}</code>
      </p>
      {request.data && (
        <>
          <h3>Body</h3>
          <pre className="source" tabIndex={0} aria-label="Request body">
            <span>{request.data}</span>
          </pre>
        </>
      )}
      {groups.map(
        ([name, fields]) =>
          fields && (
            <div key={name}>
              <h3>{name}</h3>
              <Fields fields={fields} />
            </div>
          ),
      )}
    </Section>
  );
}
