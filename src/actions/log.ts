/// The log of a run, to be read or saved.
import type { FileLog } from "./types";

const STATUS = { done: "Done", failed: "Failed", skipped: "Skipped", stopped: "Stopped" };
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function logText(action: string, logs: FileLog[]): string {
  const lines = [`Action: ${action}`, `${logs.filter((l) => l.status === "done").length} of ${logs.length} done`, ""];
  for (const log of logs) {
    lines.push(`${log.name}: ${STATUS[log.status]} (${seconds(log.milliseconds)})`);
    for (const done of log.done) lines.push(`  ${done}`);
    for (const warning of log.warnings) lines.push(`  Warning: ${warning}`);
    if (log.error) lines.push(`  ${log.status === "failed" ? "Failed" : "Why"}: ${log.error}`);
    for (const output of log.outputs) lines.push(`  Written: ${output}`);
  }
  return lines.join("\r\n") + "\r\n";
}

/** A field of a CSV file. One that a spreadsheet would take for a formula is made plain text. */
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function logCsv(logs: FileLog[]): string {
  const rows = [["File", "Result", "Seconds", "Done", "Warnings", "Error", "Written"]];
  for (const log of logs) rows.push([log.name, STATUS[log.status], (log.milliseconds / 1000).toFixed(1), log.done.join("; "), log.warnings.join("; "), log.error ?? "", log.outputs.join("; ")]);
  return rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
