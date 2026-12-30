import { useRef } from "react";

export interface Word {
  key: string;
  text: string;
  color?: string;
}

export const splitWords = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** The fill-in-the-blank part of a sentence: "Find [soccer ball ✕] and… in my photos."
 *
 * The parent holds the word being typed (``draft``), so its main button can use that word
 * without the person having to press Enter first. */
export function WordSlot({
  words,
  draft,
  onDraft,
  onAdd,
  onRemove,
  onEnterEmpty,
  onBlur,
  label,
  empty,
  autoFocus,
}: {
  words: Word[];
  draft: string;
  onDraft: (text: string) => void;
  onAdd: (names: string[]) => void;
  onRemove: (key: string) => void;
  onEnterEmpty?: () => void;
  onBlur?: () => void;
  label: string;
  empty: string;
  autoFocus?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const commit = (raw: string) => {
    const names = splitWords(raw).filter((n) => !words.some((w) => w.text.toLowerCase() === n));
    onDraft("");
    if (names.length) onAdd(names);
  };
  const placeholder = words.length ? "and…" : empty;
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
        size={(draft || placeholder).length}
        onChange={(e) => (e.target.value.endsWith(",") ? commit(e.target.value) : onDraft(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (draft.trim()) commit(draft);
            else onEnterEmpty?.();
          }
          if (e.key === "Backspace" && !draft && words.length) onRemove(words[words.length - 1].key);
        }}
        onBlur={onBlur}
        autoFocus={autoFocus}
      />
      {/* The next blank is there from the first letter on, so it's clear you can add more. */}
      {draft.trim() && (
        <button
          className="slot-next"
          aria-label="Add another thing to find"
          onMouseDown={(e) => e.preventDefault()} // keep the cursor in the text box
          onClick={() => {
            commit(draft);
            input.current?.focus();
          }}
        >
          and…
        </button>
      )}
    </span>
  );
}
