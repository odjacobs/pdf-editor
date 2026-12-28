import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { CheckFix, CheckItem, CheckResult } from "../../engine/types";
import { useLoaded } from "../panels/useLoaded";
import "./accessibility.css";

export interface CheckPanelProps {
  engine: EngineClient;
  revision: number;
  busy: boolean;
  onFix: (fix: CheckFix) => void;
  onShow: (item: CheckItem) => void;
}

const FIXES: Record<CheckFix, string> = {
  autotag: "Tag the document",
  marked: "Mark as tagged",
  title: "Set the title…",
  language: "Set the language…",
  tabs: "Set the tab order",
  alt: "Set alternate text…",
};
const STATUS: Record<CheckResult["status"], string> = { passed: "Passed", failed: "Failed", manual: "Manual check" };

/** The accessibility check of the document as it is now, with what can be done about each failure. */
export function CheckPanel({ engine, revision, busy, onFix, onShow }: CheckPanelProps) {
  const { data, error } = useLoaded(engine, (e) => e.call("accessibilityCheck"), revision);
  if (error) return <p className="panel-note panel-error">{error}</p>;
  if (!data) return <p className="panel-note">Check in progress</p>;
  const categories = [...new Set(data.results.map((r) => r.category))];
  return (
    <div className="a11y-panel">
      <p className="panel-note" role="status">
        {data.failed} failed, {data.passed} passed, {data.manual} manual {data.manual === 1 ? "check" : "checks"}
      </p>
      <div className="a11y-scroll">
        {categories.map((category) => (
          <section key={category} aria-label={category}>
            <h3 className="a11y-category">{category}</h3>
            <ul className="a11y-results">
              {data.results
                .filter((r) => r.category === category)
                .map((result) => (
                  <li key={result.id} className={`a11y-result a11y-${result.status}`} data-rule={result.id}>
                    <h4>
                      {result.title} <span className="a11y-status">{STATUS[result.status]}</span>
                    </h4>
                    <p>{result.detail}</p>
                    {result.items.length > 0 && (
                      <ul className="a11y-items">
                        {result.items.slice(0, 20).map((item, i) => (
                          <li key={i}>
                            <button onClick={() => onShow(item)}>
                              {item.page !== undefined && !item.text.startsWith("Page ") ? `Page ${item.page + 1}: ` : ""}
                              {item.text}
                            </button>
                          </li>
                        ))}
                        {result.items.length > 20 && <li>and {result.items.length - 20} more</li>}
                      </ul>
                    )}
                    {result.fix && <Button size="sm" label={FIXES[result.fix]} isDisabled={busy} onClick={() => onFix(result.fix!)} />}
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
