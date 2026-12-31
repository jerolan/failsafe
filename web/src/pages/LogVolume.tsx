import { useInfiniteQuery, useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { api, projectsQuery } from "../api";
import { ErrorMessage } from "../components/feedback";

const requestLimit = 32;
const levels = ["Trace", "Debug", "Info", "Warn", "Error", "Fatal"];
const utc = new Intl.DateTimeFormat("en-GB", {timeZone:"UTC", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit", second:"2-digit"});
type Slice = {
  begin:number; last:number; first:number; step:number; next:string;
  points:{bucket:number; level:number; count:number}[];
};
type Range = {query:string; start:string; end:string};

function buckets(pages:Slice[], last:Slice, {start,end}:Range) {
  const {begin,step,first} = last;
  const rows = Array.from({length:last.last-begin+1}, (_,i) => {
    const bucket = begin+i;
    // Keep the original nanoseconds on clipped edges, including on selection.
    const from = i === 0 ? start : new Date(bucket*step).toISOString();
    const until = bucket === last.last ? end : new Date((bucket+1)*step).toISOString();
    const label = `${utc.format(new Date(from))} – ${utc.format(new Date(until))}`;
    return {from,until,label,known:bucket>=first,counts:levels.map(()=>0),total:0};
  });
  for (const page of pages) for (const {bucket,level,count} of page.points) {
    const row = rows[bucket-begin]!;
    row.counts[level] = row.counts[level]! + count;
    row.total += count;
  }
  return rows;
}

export function LogVolume(range:Range) {
  const {query,start,end} = range;
  const [,setParams] = useSearchParams();
  const [active,setActive] = useState(0);
  const client = useQueryClient();
  const queryKey = useMemo(()=>["log-volume",query,start,end], [query,start,end]);
  const [windowStart,setWindowStart] = useState<number | null>(null);
  const [pause,setPause] = useState<"stopped" | "deadline" | null>(null);
  const loadingProjects = useIsFetching({queryKey:projectsQuery.queryKey}) > 0;
  const {data,error,isFetching,fetchNextPage} = useInfiniteQuery({
    queryKey, initialPageParam:"", enabled:false, retry:false, gcTime:0,
    queryFn:({signal,pageParam}) => {
      const params = new URLSearchParams(query);
      params.set("start",start);
      params.set("end",end);
      params.delete("cursor");
      if (pageParam) params.set("cursor",pageParam);
      return api<Slice>(`/logs/stats?${params}`, {signal});
    },
    getNextPageParam: page => page.next || undefined,
  });
  const last = data?.pages.at(-1);
  const completed = data?.pages.length ?? 0;
  const incomplete = !last || !!last.next;
  const capped = incomplete && completed - (windowStart ?? 0) >= requestLimit;
  const running = incomplete && !pause && !capped && !error;
  const stop = useCallback((reason:"stopped" | "deadline") => {
    setPause(reason);
    void client.cancelQueries({queryKey,exact:true});
  }, [client,queryKey]);

  // The time limit spans all slices. Even fast empty responses must yield
  // control on long shared intervals. Only committed pages advance the cursor.
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(()=>stop("deadline"),windowStart===null ? 15_000 : 30_000);
    return () => window.clearTimeout(timer);
  }, [running,stop,windowStart]);
  useEffect(() => {
    if (running && !loadingProjects && !isFetching) void fetchNextPage({cancelRefetch:false});
  }, [running,last,isFetching,fetchNextPage,loadingProjects]);
  function resume() {
    setWindowStart(completed);
    setPause(null);
    if (error) void fetchNextPage({cancelRefetch:false});
  }
  const rows = last && data ? buckets(data.pages,last,range) : [];
  const known = rows.filter(r=>r.known);
  const peak = Math.max(0,...known.map(r=>r.total));
  const total = known.reduce((sum,r)=>sum+r.total,0);
  const minutes = (last?.step ?? 0)/60000;
  const width = minutes < 60 ? `${minutes} min` : minutes < 1440 ? `${minutes/60} h` : `${minutes/1440} d`;
  function select(index:number) {
    const params = new URLSearchParams(query);
    params.set("start",rows[index]!.from);
    params.set("end",rows[index]!.until);
    setParams(params);
  }
  const current = rows[active];
  const description = current && `${current.label} UTC: ${current.known ? current.total+" logs" : "not counted yet"}`;
  return <section className="duration-chart log-volume" aria-label="Log volume">
    <div className="chart-scale">
      <h2>Log volume</h2>
      {!incomplete && <strong>{total.toLocaleString("en")} {total===1?"log":"logs"} total</strong>}
      {running && <button onClick={()=>stop("stopped")}>Stop counting</button>}
      {(pause || capped) && <button onClick={resume}>Continue counting</button>}
    </div>
    {incomplete && <p role="status">{error ? "Count incomplete." : capped ? `Counting paused after ${requestLimit} requests.` :
      pause==="deadline" ? "Counting paused at the time limit." : pause ? "Counting stopped." : "Counting…"}</p>}
    {error && <ErrorMessage error={error} onRetry={resume} />}
    {last && <>
      <div className="volume-key">
        {levels.map((level,i)=><span key={level}><i data-series={i} />{level}</span>)}
        {last.next && <span><i className="uncounted" />Not counted yet</span>}
      </div>
      <div className="chart-scale"><span>{width} · UTC</span><span>Peak {known.length ? peak : "—"}</span></div>
      <div className="volume-bars" role="slider" tabIndex={0} aria-label="Volume bucket" aria-valuemin={1}
        aria-valuemax={rows.length} aria-valuenow={active+1} aria-valuetext={description}
        onKeyDown={event=>{
          const next = ({ArrowLeft:active-1,ArrowRight:active+1,ArrowDown:active-1,ArrowUp:active+1,Home:0,End:rows.length-1} as Record<string,number>)[event.key];
          if (event.key==="Enter" || event.key===" ") select(active);
          else if (next!==undefined) setActive(Math.max(0,Math.min(rows.length-1,next)));
          else return;
          event.preventDefault();
        }}>
        {rows.map((row,i)=><span key={row.from} className={row.known?"":"uncounted"}
          data-active={active===i} onPointerEnter={()=>setActive(i)} onClick={()=>select(i)}>
          {row.known && row.counts.map((count,j)=>count>0 && <i key={j} data-series={j} style={{height:`${100*count/peak}%`}} />)}
        </span>)}
      </div>
      <p className="volume-selection">{description}</p>
      <div className="chart-scale"><span>{utc.format(new Date(start))}</span><span>{utc.format(new Date(end))}</span></div>
      <p>Click a bar or use the arrow keys and Enter to filter. Back restores the previous interval.</p>
      <details><summary>Volume values</summary>
        <div className="volume-table" tabIndex={0} role="region" aria-label="Scrollable counts">
          <table aria-label="Volume by level"><thead><tr><th scope="col">Interval (UTC)</th>
            {levels.map(level=><th scope="col" key={level}>{level}</th>)}<th scope="col">Total</th></tr></thead>
            <tbody>{rows.map((row,i)=><tr key={row.from}>
              <th scope="row"><button onClick={()=>select(i)}>{row.label}</button></th>
              {row.known ? [...row.counts,row.total].map((value,j)=><td key={j}>{value}</td>) : <td colSpan={7}>Not counted yet</td>}
            </tr>)}</tbody>
          </table>
        </div>
      </details>
    </>}
  </section>;
}
