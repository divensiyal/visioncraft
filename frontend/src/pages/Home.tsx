import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useSlow, Waking } from "../components/bits";
import { api, fileUrl } from "../lib/api";

const EXAMPLES: string[][] = [
  ["hard hat", "safety vest"],
  ["pothole"],
  ["ripe tomato", "unripe tomato"],
  ["motorcycle rider without helmet"],
  ["solar panel"],
];

function titleFrom(classes: string[]) {
  if (classes.length === 0) return "Untitled detector";
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (classes.length === 1) return `${cap(classes[0])} detector`;
  return `${cap(classes.slice(0, -1).join(", "))} and ${classes[classes.length - 1]}`;
}

export default function Home() {
  const [classes, setClasses] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });

  const create = useMutation({
    mutationFn: (names: string[]) => api.createProject({ name: titleFrom(names), classes: names.map((n) => ({ name: n, prompts: [] })) }),
    onSuccess: (p) => navigate(`/p/${p.id}`),
  });
  const slowCreate = useSlow(create.isPending);

  const commit = (raw: string) => {
    const parts = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!parts.length) return;
    setClasses((c) => [...c, ...parts.filter((x) => !c.includes(x))].slice(0, 12));
    setDraft("");
  };

  const all = draft.trim() ? [...classes, ...draft.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)] : classes;

  return (
    <main className="page">
      <section className="hero">
        <h1 className="sentence">
          Find{" "}
          <span className="slot">
            {classes.map((c) => (
              <span className="chip" key={c}>
                {c}
                <button aria-label={`Remove ${c}`} onClick={() => setClasses((x) => x.filter((y) => y !== c))}>
                  ✕
                </button>
              </span>
            ))}
            <input
              ref={inputRef}
              className="slot-input"
              aria-label="What should the detector find? Separate several things with commas."
              placeholder={classes.length ? "and…" : "anything"}
              value={draft}
              size={Math.max(draft.length + 1, classes.length ? 5 : 8)}
              onChange={(e) => {
                const v = e.target.value;
                if (v.endsWith(",")) commit(v);
                else setDraft(v);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (draft.trim()) commit(draft);
                  else if (classes.length) create.mutate(classes);
                }
                if (e.key === "Backspace" && !draft && classes.length) setClasses((c) => c.slice(0, -1));
              }}
              autoFocus
            />
          </span>{" "}
          in my images.
        </h1>
        <p className="hint">
          Name what you want to detect in plain words. Open-vocabulary vision models label your photos, you only check the ones they
          disagree on, and VisionCraft distills the result into a small model that runs in a browser, on a phone or behind an API.
        </p>
        <div className="row actions">
          <button className="btn big" disabled={all.length === 0 || create.isPending} onClick={() => create.mutate(all)}>
            {create.isPending ? (slowCreate ? "Waking up the server…" : "Creating…") : "Start a detector"}
          </button>
          <span className="small muted">Try:</span>
          {EXAMPLES.map((ex) => (
            <button
              key={ex.join()}
              className="btn ghost small"
              onClick={() => {
                setClasses(ex);
                setDraft("");
                inputRef.current?.focus();
              }}
            >
              {ex.join(", ")}
            </button>
          ))}
        </div>
        {create.isError && <p className="error" style={{ marginTop: "1rem" }}>{(create.error as Error).message}</p>}
      </section>

      <section className="stack" aria-labelledby="your-detectors">
        <h2 id="your-detectors">Your detectors</h2>
        <Waking loading={projects.isLoading} />
        {projects.isError && <p className="error">Can’t reach the API: {(projects.error as Error).message}</p>}
        {projects.data?.length === 0 && <p className="muted">Nothing here yet. Describe your first detector above.</p>}
        <div className="sheet">
          {projects.data?.map((p) => (
            <Link to={`/p/${p.id}`} key={p.id} className="project-card">
              <div className="frame">
                {p.cover_image ? <img src={fileUrl(`/api/files/images/${p.cover_image}?thumb=1`)} alt="" loading="lazy" /> : <div className="empty" />}
                <span className="count num">
                  {p.image_count} images{p.model_count ? `, ${p.model_count} model${p.model_count > 1 ? "s" : ""}` : ""}
                </span>
              </div>
              <div>
                <h3>{p.name}</h3>
                <div className="classes">{p.classes.map((c) => c.name).join(", ")}</div>
              </div>
            </Link>
          ))}
        </div>
      </section>
    </main>
  );
}
