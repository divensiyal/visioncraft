import { Check, Copy, Share2, Smartphone } from "lucide-react";
import { useMemo, useState } from "react";
import { renderSVG } from "uqr";

import { workspaceLink } from "../lib/api";
import { Dialog } from "./ui";

/** Button + dialog with a QR code that opens the same workspace on a phone. Projects live
 * in a per-browser workspace, so without this a phone would start with an empty list. */
export function PhoneLinkButton({ path, label = "Open on phone", className = "btn ghost small" }: { path?: string; label?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} onClick={() => setOpen(true)} title="Use VisionCraft and its live camera on your phone">
        <Smartphone size={16} /> {label}
      </button>
      {open && <PhoneLinkDialog path={path ?? window.location.pathname} onClose={() => setOpen(false)} />}
    </>
  );
}

function PhoneLinkDialog({ path, onClose }: { path: string; onClose: () => void }) {
  const link = useMemo(() => workspaceLink(path), [path]);
  const svg = useMemo(() => renderSVG(link, { ecc: "M", border: 2, pixelSize: 8, blackColor: "#1e252b", whiteColor: "#ffffff" }), [link]);
  const [copied, setCopied] = useState(false);
  const canShare = typeof navigator.share === "function";

  return (
    <Dialog open title="Open on your phone" onClose={onClose}>
      <div className="phone-link">
        <div className="qr" role="img" aria-label="QR code with your private link" dangerouslySetInnerHTML={{ __html: svg }} />
        <div className="stack" style={{ gap: "0.6rem" }}>
          <p className="small muted">
            Point your phone’s camera at the code. Your detectors open there, and on the <strong>Deploy</strong> step you can use the live
            camera or take a photo.
          </p>
          <div className="row" style={{ gap: "0.4rem" }}>
            <button
              className="btn secondary small"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                } catch {
                  window.prompt("Copy this link", link);
                }
              }}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? "Copied" : "Copy link"}
            </button>
            {canShare && (
              <button className="btn secondary small" onClick={() => void navigator.share({ title: "VisionCraft", url: link }).catch(() => {})}>
                <Share2 size={15} /> Share
              </button>
            )}
          </div>
          <p className="small faint">This link is the key to your detectors: anyone who has it can see and change them. Only send it to yourself.</p>
        </div>
      </div>
    </Dialog>
  );
}
