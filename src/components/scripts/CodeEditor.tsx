import { useRef, type KeyboardEvent } from "react";

interface Props {
  value: string;
  onChange: (value: string) => void;
  label: string;
  rows?: number;
  /** Ctrl+Enter (Command+Enter). */
  onRun?: () => void;
}

/** A plain box for script text, with line numbers. */
export function CodeEditor({ value, onChange, label, rows = 16, onRun }: Props) {
  const numbers = useRef<HTMLPreElement>(null);
  const lines = value.split("\n").length;
  const key = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onRun) {
      e.preventDefault();
      onRun();
    }
  };
  return (
    <div className="script-code">
      <pre ref={numbers} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
      </pre>
      <textarea
        aria-label={label}
        rows={rows}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={key}
        onScroll={(e) => numbers.current && (numbers.current.scrollTop = e.currentTarget.scrollTop)}
      />
    </div>
  );
}
