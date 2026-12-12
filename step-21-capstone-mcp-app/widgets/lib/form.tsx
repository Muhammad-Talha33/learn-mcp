import type { FormEvent, ReactNode } from "react";
import { Brand } from "./icons";
import type { BaseProps } from "./types";

// Form: a titled form whose submit never reloads the page; Field: one labelled
// input; FormActions: the row of buttons at the bottom. A form only collects
// what a person would type. What it sends goes through a tool call that the
// server checks like any other.

export function Form({ title, caption, onSubmit, children, badge }: BaseProps & { onSubmit: () => void; children: ReactNode; badge?: ReactNode }) {
  return (
    <form
      aria-label={title}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <Brand />
      {title && (
        <h1>
          {title}
          {badge}
        </h1>
      )}
      {caption && <p className="sub">{caption}</p>}
      {children}
    </form>
  );
}

export function Field({ id, label, children, grow }: { id: string; label: string; children: ReactNode; grow?: boolean }) {
  return (
    <div className={grow ? "grow" : undefined}>
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

export function FormActions({ children }: { children: ReactNode }) {
  return <div className="row">{children}</div>;
}
