import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Link, Outlet, useMatch } from "react-router-dom";

import { api } from "../lib/api";
import { Toaster } from "../lib/toast";
import { Logo } from "./bits";
import { PhoneLinkButton } from "./PhoneLink";

/** Top bar: the logo and the phone link. A detector's pages put its name and steps in the middle. */
export function TopBar({ children }: { children?: React.ReactNode }) {
  return (
    <header className="topbar">
      <Link to="/" className="wordmark" aria-label="VisionCraft home">
        <Logo />
        <span className={children ? "hide-in-detector" : ""}>VisionCraft</span>
      </Link>
      {children ?? <span className="spacer" />}
      {!children && (
        <a className="btn ghost small" href="https://github.com/divensiyal/visioncraft" target="_blank" rel="noreferrer">
          GitHub
        </a>
      )}
      <span className="hide-on-phone">
        <PhoneLinkButton />
      </span>
    </header>
  );
}

export default function Shell() {
  const inDetector = useMatch("/p/:projectId/*");
  useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 }); // also wakes the free server early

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
      {!inDetector && <TopBar />}
      <Outlet />
      <Toaster />
    </>
  );
}
