import type { ReactNode } from "react";
import type { BaseProps } from "./types";

// Panel: the frame every part of a screen sits in, with its heading, caption,
// and the same loading and error states everywhere.

export function Panel({ title, caption, children, level = 2 }: BaseProps & { children: ReactNode; level?: 1 | 2 }) {
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <section className={level === 1 ? "screen" : "panel"} aria-label={title}>
      {title && <Heading>{title}</Heading>}
      {caption && <p className="sub">{caption}</p>}
      {children}
    </section>
  );
}

/** What a screen shows before its data arrives, or when the call failed. */
export function StateNote({ error, problem, loading }: { error?: string | null; problem?: string | null; loading: string }) {
  if (error) return <p className="error">Couldn't connect to the chat: {error}</p>;
  if (problem) return <p className="error">{problem}</p>;
  return <p className="muted">{loading}</p>;
}
