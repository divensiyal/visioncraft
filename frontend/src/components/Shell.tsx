import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Link, Outlet, useMatch } from "react-router-dom";

import { api } from "../lib/api";
import { Toaster } from "../lib/toast";
import { Logo } from "./bits";
import { PhoneLinkButton } from "./PhoneLink";

export default function Shell() {
  const m = useMatch("/p/:projectId/*");
  const projectId = m?.params.projectId;
  const project = useQuery({ queryKey: ["project", projectId], queryFn: () => api.project(projectId!), enabled: !!projectId });
  const info = useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 });

  // A file dropped outside the upload area must not make the browser leave the app to open it.
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, []);

  return (
    <>
      <header className="topbar">
        <Link to="/" className="wordmark" aria-label="VisionCraft home">
          <Logo />
          VisionCraft
        </Link>
        {projectId && project.data && (
          <>
            <span className="faint" aria-hidden>
              /
            </span>
            <Link to={`/p/${projectId}`} className="crumb">
              {project.data.name}
            </Link>
          </>
        )}
        <span className="spacer" />
        {info.data && (
          <span className="compute-chip small" title="Where auto-labeling and training run">
            <span className="dot" aria-hidden />
            {info.data.worker.name === "modal" ? info.data.worker.device : `Local ${info.data.worker.device ?? ""}`.trim()}
          </span>
        )}
        <span className="hide-narrow">
          <PhoneLinkButton />
        </span>
        <a className="btn ghost small" href="https://github.com/divensiyal/visioncraft" target="_blank" rel="noreferrer">
          Source
        </a>
      </header>
      <Outlet />
      <Toaster />
    </>
  );
}
