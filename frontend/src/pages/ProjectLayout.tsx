import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate, useOutletContext, useParams } from "react-router-dom";

import { JobProgress, Waking } from "../components/bits";
import { ConfirmDialog, Menu, MenuItem } from "../components/ui";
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
  const title = useRef<HTMLHeadingElement>(null);
  const stepsNav = useRef<HTMLElement>(null);
  // Re-run the fade-in only when switching steps, not when moving between review images.
  const stepKey = useLocation().pathname.split("/")[3] ?? "";
  const projectName = project.data?.name;
  useEffect(() => {
    if (!projectName) return;
    document.title = `${projectName} · VisionCraft`;
    return () => {
      document.title = "VisionCraft: describe it, get an object detector";
    };
  }, [projectName]);

  // On narrow screens the step bar scrolls sideways: keep the current step in view.
  const ready = !!project.data;
  useEffect(() => {
    const nav = stepsNav.current;
    const active = nav?.querySelector<HTMLElement>(".step.active");
    if (!nav || !active || nav.scrollWidth <= nav.clientWidth) return;
    const left = active.getBoundingClientRect().left - nav.getBoundingClientRect().left + nav.scrollLeft;
    if (left < nav.scrollLeft || left + active.offsetWidth > nav.scrollLeft + nav.clientWidth)
      nav.scrollTo({ left: left - 16, behavior: "smooth" });
  }, [stepKey, ready]);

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
  const steps: { to: string; label: string; badge?: string; attention?: boolean; end?: boolean; title?: string }[] = [
    { to: "", label: "Images", badge: s.total ? String(s.total) : undefined, end: true, title: `${s.total} uploaded` },
    s.stale
      ? { to: "label", label: "Auto-label", badge: `${s.stale} outdated`, attention: true, title: "Labelled before your last class change" }
      : { to: "label", label: "Auto-label", badge: s.by_status.new ? `${s.by_status.new} new` : undefined, title: `${s.total - s.by_status.new} labelled` },
    { to: "review", label: "Review", badge: toReview ? String(toReview) : undefined, attention: toReview > 0, title: toReview ? `${toReview} to check` : `${s.by_status.reviewed} checked` },
    { to: "train", label: "Train", badge: s.trainable_images ? `${s.trainable_images} ready` : undefined },
    { to: "deploy", label: "Deploy", badge: p.model_count ? `${p.model_count} model${p.model_count === 1 ? "" : "s"}` : undefined },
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

  const startRename = () => {
    const el = title.current;
    if (!el) return;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };

  return (
    <main className="page">
      <div className="project-head">
        <div className="project-title">
          <h1
            ref={title}
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            onBlur={(e) => {
              const v = e.currentTarget.textContent?.trim();
              if (v && v !== p.name) rename.mutate(v);
              else e.currentTarget.textContent = p.name;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === "Escape") {
                e.preventDefault();
                if (e.key === "Escape") e.currentTarget.textContent = p.name;
                e.currentTarget.blur();
              }
            }}
            title="Click to rename"
          >
            {p.name}
          </h1>
          <div className="class-chips">
            {p.classes.map((c) => (
              <span className="class-chip" key={c.id}>
                <i style={{ background: c.color }} aria-hidden />
                {c.name}
              </span>
            ))}
            <Link to="label" className="chip-link">
              {p.classes.length ? "Edit" : "Add what to find"}
            </Link>
          </div>
        </div>
        <Menu label="Detector options" className="btn ghost icon" trigger={<MoreHorizontal size={20} />}>
          {(close) => (
            <>
              <MenuItem
                icon={<Pencil size={16} />}
                onClick={() => {
                  close();
                  setTimeout(startRename, 0);
                }}
              >
                Rename
              </MenuItem>
              <MenuItem
                icon={<Trash2 size={16} />}
                danger
                onClick={() => {
                  close();
                  setConfirmDelete(true);
                }}
              >
                Delete detector…
              </MenuItem>
            </>
          )}
        </Menu>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title={`Delete “${p.name}”?`}
        confirmLabel={remove.isPending ? "Deleting…" : "Delete detector"}
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onClose={() => setConfirmDelete(false)}
      >
        <p>
          This removes its {s.total} image{s.total === 1 ? "" : "s"}, every label and {p.model_count ? `all ${p.model_count} trained model${p.model_count === 1 ? "" : "s"}` : "any trained models"}. It can’t be undone.
        </p>
        {remove.isError && <p className="error small" style={{ marginTop: "0.75rem" }}>Couldn’t delete: {(remove.error as Error).message}</p>}
      </ConfirmDialog>

      <nav className="steps" aria-label="Pipeline" ref={stepsNav}>
        {steps.map((st, i) => (
          <NavLink key={st.label} to={st.to} end={st.end} className="step" title={st.title}>
            <span className="step-n num">{i + 1}</span>
            <span className="step-label">{st.label}</span>
            {st.badge && <span className={`step-badge num ${st.attention ? "attention" : ""}`}>{st.badge}</span>}
          </NavLink>
        ))}
      </nav>

      {activeJob && (
        <div className="job-strip">
          <JobProgress job={activeJob} onCancel={() => cancel.mutate(activeJob.id)} />
        </div>
      )}

      <div className="step-body" key={stepKey}>
        <Outlet context={ctx} />
      </div>
    </main>
  );
}
