import { useRef, useState } from "react";

export interface Word {
  key: string;
  text: string;
  color?: string;
}

const split = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** The fill-in-the-blank part of a sentence: "Find [soccer ball ✕] and… in my photos." */
export function WordSlot({
  words,
  onAdd,
  onRemove,
  onEnterEmpty,
  onDraft,
  label,
  empty,
  more = "and…",
  autoFocus,
}: {
  words: Word[];
  onAdd: (names: string[]) => void;
  onRemove: (key: string) => void;
  onEnterEmpty?: () => void;
  onDraft?: (names: string[]) => void;
  label: string;
  empty: string;
  more?: string;
  autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const change = (v: string) => {
    setDraft(v);
    onDraft?.(split(v));
  };
  const commit = (raw: string) => {
    const names = split(raw).filter((n) => !words.some((w) => w.text.toLowerCase() === n));
    change("");
    if (names.length) onAdd(names);
  };
  const placeholder = words.length ? more : empty;
  return (
    <span className="slot">
      {words.map((w) => (
        <span className="word" key={w.key} style={w.color ? { borderColor: w.color } : undefined}>
          {w.text}
          <button
            aria-label={`Remove ${w.text}`}
            onClick={() => {
              onRemove(w.key);
              input.current?.focus();
            }}
          >
            ✕
          </button>
        </span>
      ))}
      <input
        ref={input}
        className="slot-input"
        aria-label={label}
        placeholder={placeholder}
        value={draft}
        size={Math.max(draft.length + 1, placeholder.length)}
        onChange={(e) => (e.target.value.endsWith(",") ? commit(e.target.value) : change(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (draft.trim()) commit(draft);
            else onEnterEmpty?.();
          }
          if (e.key === "Backspace" && !draft && words.length) onRemove(words[words.length - 1].key);
        }}
        onBlur={() => draft.trim() && commit(draft)}
        autoFocus={autoFocus}
      />
    </span>
  );
}
