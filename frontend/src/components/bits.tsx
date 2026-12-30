import { useEffect, useState } from "react";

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

export function Progress({ value }: { value: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${Math.max(2, value * 100)}%` }} />
    </div>
  );
}

/** The running job, as one line under the top bar. */
export function JobProgress({ job, onCancel }: { job: Job; onCancel: () => void }) {
  return (
    <div className="job-strip" role="status">
      <Progress value={job.progress} />
      <div>
        <strong>{job.kind === "label" ? "Labelling" : "Training"}</strong>
        <span className="muted num">
          {Math.round(job.progress * 100)}%{job.message ? `, ${job.message}` : ""}
        </span>
        <span className="spacer" />
        <span className="muted hide-on-phone">Keep this page open</span>
        <button className="btn ghost small" onClick={onCancel}>
          Stop
        </button>
      </div>
    </div>
  );
}

export function pct(v: number | undefined, digits = 0) {
  if (v === undefined || Number.isNaN(v)) return "–";
  return `${(v * 100).toFixed(digits)}%`;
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
  return (
    <div className="error" role="alert">
      <span>
        <strong>The last {kind === "train" ? "training" : "labelling"} run failed.</strong> {last.error ?? "No error message was recorded."}
      </span>
      {onRetry && (
        <button className="btn small" disabled={retrying} onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
