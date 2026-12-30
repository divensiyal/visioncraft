import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Pencil, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate, useOutletContext, useParams } from "react-router-dom";

import { JobProgress, Waking } from "../components/bits";
import { PhoneLinkDialog } from "../components/PhoneLink";
import { TopBar } from "../components/Shell";
import { Dialog, Menu, MenuItem } from "../components/ui";
import { api, type Job, type Project } from "../lib/api";
import { deleteDetector } from "../lib/undo";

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
      for (const k of ["project", "images", "models", "queue", "quality"]) void qc.invalidateQueries({ queryKey: [k, projectId] });
    }
    prevActive.current = activeJob?.id;
  }, [activeJob, projectId, qc]);

  const rename = useMutation({
    mutationFn: (name: string) => api.patchProject(projectId, { name }),
    onSuccess: (p) => {
      qc.setQueryData(["project", projectId], p);
      void qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });
  const cancel = useMutation({ mutationFn: (id: string) => api.cancelJob(id), onSuccess: () => jobs.refetch() });
  const [renaming, setRenaming] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);

  const stepKey = useLocation().pathname.split("/")[3] ?? "";
  const projectName = project.data?.name;
  useEffect(() => {
    if (!projectName) return;
    document.title = `${projectName} · VisionCraft`;
    return () => {
      document.title = "VisionCraft: describe it, get an object detector";
    };
  }, [projectName]);

  if (project.isLoading || !project.data)
    return (
      <>
        <TopBar />
        <main className="page">
          {project.isLoading ? (
            <Waking loading />
          ) : (
            <p>
              This detector doesn’t exist here. It may have been deleted, or it belongs to another browser. <Link to="/">Go to your detectors</Link>
            </p>
          )}
        </main>
      </>
    );

  const p = project.data;
  const s = p.stats!;
  const toCheck = s.by_status.needs_review || s.audit_pending;
  const steps: { to: string; label: string; count?: number; attention?: boolean; end?: boolean }[] = [
    { to: "", label: "Photos", count: s.total, end: true },
    { to: "label", label: "Label" },
    { to: "review", label: "Check", count: toCheck, attention: true },
    { to: "train", label: "Train" },
    { to: "deploy", label: "Use" },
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
    <>
      <TopBar>
        <Menu
          label="Detector options"
          className="detector-name"
          align="start"
          trigger={
            <>
              <span className="ellipsis">{p.name}</span>
              <ChevronDown size={16} />
            </>
          }
        >
          {(close) => (
            <>
              <MenuItem
                icon={<Pencil size={16} />}
                onClick={() => {
                  close();
                  setRenaming(true);
                }}
              >
                Rename
              </MenuItem>
              <MenuItem
                icon={<Smartphone size={16} />}
                onClick={() => {
                  close();
                  setPhoneOpen(true);
                }}
              >
                Open on another device
              </MenuItem>
              <MenuItem
                icon={<Trash2 size={16} />}
                danger
                onClick={() => {
                  close();
                  navigate("/");
                  deleteDetector(qc, p);
                }}
              >
                Delete detector
              </MenuItem>
            </>
          )}
        </Menu>
        <nav className="steps" aria-label="Steps">
          {steps.map((st) => (
            <NavLink key={st.label} to={st.to} end={st.end} className="step">
              {st.label}
              {!!st.count && <span className={`num ${st.attention ? "attention" : "faint"}`}>{st.count}</span>}
            </NavLink>
          ))}
        </nav>
      </TopBar>

      {activeJob && <JobProgress job={activeJob} onCancel={() => cancel.mutate(activeJob.id)} />}
      {phoneOpen && <PhoneLinkDialog path={window.location.pathname} onClose={() => setPhoneOpen(false)} />}
      <RenameDialog open={renaming} name={p.name} onClose={() => setRenaming(false)} onSave={(n) => rename.mutate(n)} />

      <main className="page" key={stepKey}>
        <Outlet context={ctx} />
      </main>
    </>
  );
}

function RenameDialog({ open, name, onClose, onSave }: { open: boolean; name: string; onClose: () => void; onSave: (name: string) => void }) {
  const [value, setValue] = useState(name);
  useEffect(() => {
    if (open) setValue(name);
  }, [open, name]);
  const v = value.trim();
  return (
    <Dialog open={open} title="Rename detector" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (v && v !== name) onSave(v);
          onClose();
        }}
      >
        <input type="text" aria-label="Name" value={value} maxLength={120} onChange={(e) => setValue(e.target.value)} autoFocus />
        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!v}>
            Rename
          </button>
        </div>
      </form>
    </Dialog>
  );
}
