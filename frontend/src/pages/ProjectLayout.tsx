import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useNavigate, useOutletContext, useParams } from "react-router-dom";

import { JobProgress, Waking } from "../components/bits";
import { api, type Job, type Project } from "../lib/api";

export interface ProjectCtx {
  project: Project;
  activeJob: Job | undefined;
  lastJobs: Job[];
  refresh: () => void;
}

export function useProject() {
  return useOutletContext<ProjectCtx>();
}

export default function ProjectLayout() {
  const { projectId = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const jobs = useQuery({
    queryKey: ["jobs", projectId],
    queryFn: () => api.jobs(projectId),
    refetchInterval: (q) => (q.state.data?.some((j) => j.status === "running" || j.status === "queued") ? 1500 : false),
  });
  const activeJob = jobs.data?.find((j) => j.status === "running" || j.status === "queued");
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.project(projectId),
    refetchInterval: activeJob ? 2500 : false,
  });

  // When a job finishes, refresh everything that depends on it.
  const prevActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (prevActive.current && !activeJob) {
      void qc.invalidateQueries({ queryKey: ["project", projectId] });
      void qc.invalidateQueries({ queryKey: ["images", projectId] });
      void qc.invalidateQueries({ queryKey: ["models", projectId] });
      void qc.invalidateQueries({ queryKey: ["queue", projectId] });
      void qc.invalidateQueries({ queryKey: ["quality", projectId] });
    }
    prevActive.current = activeJob?.id;
  }, [activeJob, projectId, qc]);

  const rename = useMutation({
    mutationFn: (name: string) => api.patchProject(projectId, { name }),
    onSuccess: (p) => qc.setQueryData(["project", projectId], p),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteProject(projectId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      navigate("/");
    },
  });
  const cancel = useMutation({ mutationFn: (id: string) => api.cancelJob(id), onSuccess: () => jobs.refetch() });
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (project.isLoading)
    return (
      <main className="page">
        <Waking loading />
      </main>
    );
  if (project.isError || !project.data)
    return (
      <main className="page">
        <p className="error">This detector doesn’t exist in your workspace.</p>
      </main>
    );

  const p = project.data;
  const s = p.stats!;
  const toReview = s.by_status.needs_review + s.audit_pending;
  const steps = [
    { to: "", label: "Images", meta: `${s.total} uploaded`, end: true },
    { to: "label", label: "Auto-label", meta: s.stale ? `${s.stale} outdated` : `${s.total - s.by_status.new} labelled`, attention: s.stale > 0 },
    { to: "review", label: "Review", meta: toReview ? `${toReview} to check` : `${s.by_status.reviewed} checked`, attention: toReview > 0 },
    { to: "train", label: "Train", meta: `${s.trainable_images} ready` },
    { to: "deploy", label: "Deploy", meta: p.model_count ? `${p.model_count} model${p.model_count === 1 ? "" : "s"}` : "browser, API, edge" },
  ];

  const ctx: ProjectCtx = {
    project: p,
    activeJob,
    lastJobs: jobs.data ?? [],
    refresh: () => {
      void project.refetch();
      void jobs.refetch();
    },
  };

  return (
    <main className="page">
      <div className="project-head">
        <div className="stack" style={{ gap: "0.35rem" }}>
          <h1
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            onBlur={(e) => {
              const v = e.currentTarget.textContent?.trim();
              if (v && v !== p.name) rename.mutate(v);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
            title="Click to rename"
          >
            {p.name}
          </h1>
          <p className="muted">
            Finds {p.classes.map((c) => c.name).join(", ") || "nothing yet"}.{" "}
            <Link to="label" className="small">
              Add or change what it finds
            </Link>
          </p>
        </div>
        <div className="stack" style={{ gap: "0.4rem", justifyItems: "end" }}>
          {confirmDelete ? (
            <div className="row" style={{ gap: "0.5rem" }}>
              <span className="small">Delete all images, labels and models?</span>
              <button className="btn danger-solid small" disabled={remove.isPending} onClick={() => remove.mutate()}>
                {remove.isPending ? "Deleting…" : "Yes, delete"}
              </button>
              <button className="btn ghost small" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button className="btn danger small" onClick={() => setConfirmDelete(true)}>
              Delete detector
            </button>
          )}
          {remove.isError && <p className="error small">Couldn’t delete: {(remove.error as Error).message}</p>}
        </div>
      </div>

      <nav className="pipeline" aria-label="Pipeline">
        {steps.map((st, i) => (
          <NavLink key={st.label} to={st.to} end={st.end} className={({ isActive }) => (isActive ? "active" : "")}>
            <span className="n num">{i + 1}</span>
            <span className="label">{st.label}</span>
            <span className={`meta num ${st.attention ? "attention" : ""}`}>{st.meta}</span>
          </NavLink>
        ))}
      </nav>

      {activeJob && (
        <div className="panel" style={{ marginBottom: "1.5rem" }}>
          <JobProgress job={activeJob} onCancel={() => cancel.mutate(activeJob.id)} />
        </div>
      )}

      <Outlet context={ctx} />
    </main>
  );
}
