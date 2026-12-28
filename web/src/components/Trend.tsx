import { usePreferences } from "../preferences";
import type { Issue } from "../api";

export function Period({ value, change, label = "Trend period" }: { label?: string; value: string; change: (period: string) => void }) {
  return <label>{label}{" "}
    <select value={value} onChange={event => change(event.target.value)}>
      <option value="24h">24 hours</option>
      <option value="14d">14 days</option>
    </select>
  </label>;
}

export function Trend({ stats }: Pick<Issue, "stats">) {
  const points = stats["14d"] ?? stats["24h"]!;
  const daily = points.length === 14;
  const counts = points.map(([, count]) => count);
  const total = counts.reduce((a, b) => a + b, 0);
  const peak = Math.max(1, ...counts);
  const start = usePreferences().format(points[0]![0] * 1000, daily ? "day" : "hour");
  const label = `${total} ${total === 1 ? "event" : "events"} in ${daily ? "14 days" : "24 hours"}. Counts per ${daily ? "day" : "hour"} from ${start}: ${counts.join(", ")}`;
  return <svg className="trend" role="img" aria-label={label} viewBox={`0 0 ${points.length * 6} 26`} preserveAspectRatio="none">
    <title>{label}</title>
    <path d={`M0 25.5 H${points.length * 6}`} stroke="currentColor" />
    {points.map(([time, count], i) => {
      const height = count ? Math.max(2, 24 * count / peak) : 0;
      return <rect key={time} x={6 * i} y={25 - height} width={5} height={height} fill="currentColor" />;
    })}
  </svg>;
}
