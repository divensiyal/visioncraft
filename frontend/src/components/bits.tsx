import { useEffect, useRef, useState } from "react";

import type { Job } from "../lib/api";

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" fill="#1E252B" />
      <path d="M8 11V8h3M21 8h3v3M24 21v3h-3M11 24H8v-3" stroke="#EDF0EE" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      <circle cx="16" cy="16" r="4.2" fill="none" stroke="#D33A2C" strokeWidth="2.2" />
    </svg>
  );
}

/** A hand-drawn grease-pencil loop, the mark photographers put around frames worth a
 * second look. Deterministic wobble per seed so thumbnails don't all look identical. */
export function GreaseCircle({ seed = "x", strength = 1 }: { seed?: string; strength?: number }) {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const r = (k: number) => (((h >> k) & 15) - 7.5) / 7.5; // -1..1
  const d = `M ${50 + r(1) * 6} ${7 + r(2) * 2}
    C ${86 + r(3) * 4} ${6 + r(4) * 3}, ${98 + r(5) * 2} ${40 + r(6) * 5}, ${93 + r(7) * 3} ${70 + r(8) * 4}
    C ${88 + r(9) * 3} ${95 + r(10) * 2}, ${30 + r(11) * 5} ${99 + r(12) * 1}, ${9 + r(13) * 3} ${78 + r(14) * 4}
    C ${-2 + r(15) * 2} ${55 + r(16) * 5}, ${4 + r(17) * 3} ${16 + r(18) * 4}, ${42 + r(19) * 5} ${4 + r(20) * 2}
    C ${56 + r(21) * 4} ${2 + r(22) * 2}, ${66 + r(23) * 3} ${8 + r(24) * 2}, ${72 + r(25) * 3} ${12 + r(26) * 2}`;
  return (
    <svg className="grease" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
      <path d={d} fill="none" stroke="var(--grease)" strokeWidth={2.6} strokeLinecap="round" opacity={0.55 + 0.4 * strength} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function Progress({ value }: { value: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${Math.max(2, value * 100)}%` }} />
    </div>
  );
}

export function JobProgress({ job, onCancel }: { job: Job; onCancel?: () => void }) {
  const active = job.status === "running" || job.status === "queued";
  return (
    <div className="stack" style={{ gap: "0.5rem" }}>
      <div className="row between">
        <span>
          <strong>{job.kind === "label" ? "Auto-labeling" : "Training"}</strong>{" "}
          <span className="muted">{active ? job.message || "starting" : job.status}</span>
        </span>
        <span className="row" style={{ gap: "0.5rem" }}>
          <span className="num muted">{Math.round(job.progress * 100)}%</span>
          {active && onCancel && (
            <button className="btn ghost small" onClick={onCancel}>
              Stop
            </button>
          )}
        </span>
      </div>
      {active && <Progress value={job.progress} />}
      {job.status === "failed" && <div className="error">{job.error}</div>}
    </div>
  );
}

export function pct(v: number | undefined, digits = 0) {
  if (v === undefined || Number.isNaN(v)) return "–";
  return `${(v * 100).toFixed(digits)}%`;
}

export function useInterval(cb: () => void, ms: number | null) {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    if (ms === null) return;
    const id = setInterval(() => ref.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}

/** True once ``loading`` has lasted longer than ``ms`` (free-tier servers sleep when idle). */
export function useSlow(loading: boolean, ms = 3500) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), ms);
    return () => clearTimeout(t);
  }, [loading, ms]);
  return slow;
}

export function Waking({ loading }: { loading: boolean }) {
  const slow = useSlow(loading);
  if (!loading) return null;
  return (
    <p className="muted">
      {slow ? "Waking up the server. Free hosting sleeps when idle, so the first request can take up to a minute." : "Loading…"}
    </p>
  );
}

/** Shows the most recent run of ``kind`` if it failed, so errors never vanish silently. */
export function LastRunFailed({ jobs, kind, onRetry, retrying }: { jobs: Job[]; kind: Job["kind"]; onRetry?: () => void; retrying?: boolean }) {
  const last = jobs.find((j) => j.kind === kind);
  if (!last || last.status !== "failed") return null;
  const what = kind === "train" ? "training run" : "auto-labeling run";
  return (
    <div className="error stack" style={{ gap: "0.5rem" }} role="alert">
      <strong>The last {what} failed.</strong>
      <span className="small" style={{ wordBreak: "break-word" }}>
        {last.error ?? "No error message was recorded."}
      </span>
      {onRetry && (
        <button className="btn small" style={{ justifySelf: "start" }} disabled={retrying} onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
