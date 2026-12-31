import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useSlow, Waking } from "../components/bits";
import { Menu, MenuItem } from "../components/ui";
import { splitWords, WordSlot } from "../components/WordSlot";
import { api, fileUrl } from "../lib/api";
import { deleteDetector, useHidden } from "../lib/undo";

const EXAMPLES: string[][] = [["hard hat", "safety vest"], ["pothole"], ["ripe tomato", "unripe tomato"], ["solar panel"]];

function titleFrom(classes: string[]) {
  if (classes.length === 0) return "Untitled detector";
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (classes.length === 1) return `${cap(classes[0])} detector`;
  return `${cap(classes.slice(0, -1).join(", "))} and ${classes[classes.length - 1]}`;
}

export default function Home() {
  const qc = useQueryClient();
  const hidden = useHidden();
  const [classes, setClasses] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const shown = projects.data?.filter((p) => !hidden.has(p.id));

  const create = useMutation({
    mutationFn: (names: string[]) => api.createProject({ name: titleFrom(names), classes: names.map((n) => ({ name: n, prompts: [] })) }),
    onSuccess: (p) => navigate(`/p/${p.id}`),
  });
  const slowCreate = useSlow(create.isPending);
  const all = [...new Set([...classes, ...splitWords(draft)])]; // the word being typed counts too

  return (
    <main className="page">
      <section className="hero">
        <h1 className="sentence">
          Find{" "}
          <WordSlot
            words={classes.map((c) => ({ key: c, text: c }))}
            onAdd={(names) => setClasses((c) => [...c, ...names].slice(0, 12))}
            onRemove={(k) => setClasses((c) => c.filter((x) => x !== k))}
            draft={draft}
            onDraft={setDraft}
            onEnterEmpty={() => classes.length && create.mutate(classes)}
            label="What should the detector find? Separate several things with commas."
            empty="anything"
            autoFocus
          />{" "}
          in my photos.
        </h1>
        <p className="lede">
          Say what to look for. VisionCraft labels your photos, asks you about the ones it isn’t sure of, and trains a small model that
          runs on your phone.
        </p>
        <div className="row actions">
          <button className="btn big" disabled={all.length === 0 || create.isPending} onClick={() => create.mutate(all)}>
            {create.isPending ? (slowCreate ? "Waking up the server…" : "Creating…") : "Start a detector"}
          </button>
          <span className="examples">
            or try{" "}
            {EXAMPLES.map((ex) => (
              <button
                key={ex.join()}
                className="link"
                onClick={() => {
                  setClasses(ex);
                  setDraft("");
                }}
              >
                {ex.join(" + ")}
              </button>
            ))}
          </span>
        </div>
        {create.isError && <p className="error">{(create.error as Error).message}</p>}
      </section>

      <section className="detectors" aria-label="Your detectors">
        <Waking loading={projects.isLoading} />
        {projects.isError && <p className="error">Can’t reach the server: {(projects.error as Error).message}</p>}
        {!!shown?.length && <h2>Your detectors</h2>}
        <div className="sheet">
          {shown?.map((p) => (
            <div key={p.id} className="project-card">
              <Link to={`/p/${p.id}`}>
                {p.cover_image ? <img src={fileUrl(`/api/files/images/${p.cover_image}?thumb=1`)} alt="" loading="lazy" /> : <span className="blank" />}
                <strong>{p.name}</strong>
                <span className="muted num">
                  {p.image_count ? `${p.image_count} photo${p.image_count === 1 ? "" : "s"}` : "No photos yet"}
                  {p.model_count ? `, ${p.model_count} model${p.model_count > 1 ? "s" : ""}` : ""}
                </span>
              </Link>
              <Menu label={`Options for ${p.name}`} className="btn ghost icon" trigger={<MoreHorizontal size={18} />}>
                {(close) => (
                  <MenuItem
                    icon={<Trash2 size={16} />}
                    danger
                    onClick={() => {
                      close();
                      deleteDetector(qc, p);
                    }}
                  >
                    Delete
                  </MenuItem>
                )}
              </Menu>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}
