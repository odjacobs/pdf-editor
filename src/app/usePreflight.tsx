import { useRef, useState } from "react";
import { PreflightDialog } from "../components/preflight/PreflightDialog";
import { ProfileEditor } from "../components/preflight/ProfileEditor";
import { ResultsPanel } from "../components/preflight/ResultsPanel";
import { freeName, loadProfiles, storeProfiles } from "../components/preflight/store";
import "../components/preflight/preflight.css";
import { BUILT_IN, fixesFor, mergeResults, profileFromJson, profileToJson, reportText, type OfferedFix } from "../engine/preflight-profiles";
import type { PreflightFix, PreflightPlace, PreflightProfile, PreflightResult } from "../engine/preflight-types";
import type { PageInfo, Rect, Standard } from "../engine/types";
import { chooseSaveTarget, pickFiles, writePdf } from "../platform/files";
import type { Feature, FeatureArgs } from "./feature";

/** Pages looked through at a time, so that a long document shows its progress and can be stopped. */
const STRETCH = 100;
/** The fix-ups that change neither what a page says nor how it looks enough to ask first. */
const SAFE: PreflightFix["kind"][] = ["embed-fonts", "thicken-lines", "set-boxes"];

interface Analysis {
  profile: PreflightProfile;
  result: PreflightResult;
  /** The state of the document it was made of. */
  of: string;
}

const PANEL = "preflight";

/** Preflight: checking against print-production profiles, and fixing. */
export function usePreflight({ engine, dialogs, doc, busy, run, applyInfo, showPanel, goTo }: FeatureArgs): Feature {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<{ profile: PreflightProfile; replaces: string | null } | null>(null);
  const [own, setOwn] = useState(loadProfiles);
  const [chosen, setChosen] = useState(BUILT_IN[0].name);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [mark, setMark] = useState<{ page: number; box: Rect } | null>(null);
  const stop = useRef(false);
  const state = doc ? `${doc.name}:${doc.revision}` : "";
  /** The revision the edits of this feature lead to, which the hook's own `doc` does not show until the next render. */
  const latest = useRef(state);
  latest.current = state;

  const keep = (profiles: PreflightProfile[]) => {
    setOwn(profiles);
    storeProfiles(profiles);
  };

  /** Look through the document; null when stopped before anything was seen. */
  const look = async (profile: PreflightProfile): Promise<PreflightResult> => {
    stop.current = false;
    const total = doc?.pages.length ?? 0;
    setProgress({ done: 0, total });
    let result = await engine.call("preflight", profile, { first: 0, count: STRETCH });
    while (result.analyzed < result.pageCount && !stop.current) {
      setProgress({ done: result.analyzed, total: result.pageCount });
      result = mergeResults(result, await engine.call("preflight", profile, { first: result.analyzed, count: STRETCH }));
    }
    return result;
  };

  /** Make one fix-up and say what it did. */
  const apply = async (offered: OfferedFix): Promise<{ line: string[]; changed: number }> => {
    const out = await engine.call("preflightFix", offered.fix);
    if (out.changed) applyInfo(out.info);
    return { line: [out.changed ? `${offered.label}: complete.` : `${offered.label}: the program changed nothing.`, ...out.notes], changed: out.changed };
  };

  const analyze = (profile: PreflightProfile, andFix = false) =>
    run(async () => {
      if (!doc) return;
      try {
        let of = latest.current;
        let result = await look(profile);
        const lines: string[] = [];
        if (andFix) {
          let changes = 0;
          for (const offered of fixesFor(result, profile).filter((f) => SAFE.includes(f.fix.kind))) {
            const out = await apply(offered);
            lines.push(...out.line);
            if (out.changed) changes++;
          }
          if (!lines.length) lines.push("There are no automatic corrections for these findings. See the corrections below.");
          if (changes) {
            result = await look(profile);
            // Each change that was made is one revision on.
            of = `${doc.name}:${doc.revision + changes}`;
          }
        }
        setAnalysis({ profile, result, of });
        setDone(lines);
        setMark(null);
        setOpen(false);
        showPanel(PANEL);
      } finally {
        setProgress(null);
      }
    });

  const fix = (offered: OfferedFix) =>
    run(async () => {
      if (!doc || !analysis) return;
      const { line, changed } = await apply(offered);
      setDone(line);
      setMark(null);
      if (!changed) return;
      try {
        const result = await look(analysis.profile);
        setAnalysis({ profile: analysis.profile, result, of: `${doc.name}:${doc.revision + 1}` });
      } finally {
        setProgress(null);
      }
    }, true);

  const save = (format: "pdf" | "text") =>
    run(async () => {
      if (!doc || !analysis) return;
      const name = `${doc.name.replace(/\.pdf$/i, "")} preflight.${format === "pdf" ? "pdf" : "txt"}`;
      // Where to save is asked first: a browser lets a page ask only straight after a click.
      const target = await chooseSaveTarget(name, true);
      if (!target) return;
      const bytes = format === "pdf" ? await engine.call("preflightReport", analysis.result, doc.name) : new Blob([reportText(analysis.result, doc.name)], { type: "text/plain" });
      await writePdf(bytes, name, target);
    });

  const convert = (standard: Standard) =>
    run(async () => {
      if (!doc) return;
      const name = `${doc.name.replace(/\.pdf$/i, "")} ${standard.replace("/", "")}.pdf`;
      const target = await chooseSaveTarget(name);
      if (!target) return;
      const out = await engine.call("convertToStandard", { standard });
      if (!out.bytes) {
        setDone([`The program did not create a ${standard} copy because of these problems:`, ...out.remaining.map((p) => `${p.message}${p.fixable ? " (File > PDF/A and PDF/X can correct this)" : ""}`)]);
        return;
      }
      await writePdf(out.bytes, name, target);
      setDone([`The program saved a ${standard} copy.`]);
    }, true);

  const importProfile = () =>
    run(async () => {
      for (const file of await pickFiles(".json,application/json")) {
        const profile = profileFromJson(await file.text());
        const named = { ...profile, name: freeName(profile.name, own) };
        keep([...own, named]);
        setChosen(named.name);
      }
    });

  const exportProfile = (profile: PreflightProfile) =>
    run(async () => {
      const name = `${profile.name.replace(/[\\/:*?"<>|]/g, "-")}.json`;
      const target = await chooseSaveTarget(name, true);
      if (target) await writePdf(new Blob([profileToJson(profile)], { type: "application/json" }), name, target);
    });

  const deleteProfile = async (profile: PreflightProfile) => {
    const answer = await dialogs.choose({
      title: "Delete profile",
      message: `Delete the profile "${profile.name}"?`,
      buttons: [{ id: "delete", label: "Delete", kind: "destructive" }, { id: "cancel", label: "Cancel" }],
    });
    if (answer === "delete") {
      keep(own.filter((p) => p.name !== profile.name));
      setChosen(BUILT_IN[0].name);
    }
    setOpen(true);
  };

  const place = (at: PreflightPlace) => {
    setMark(at.box ? { page: at.page, box: at.box } : null);
    goTo(at.page, at.box ? [at.box[0], at.box[1]] : null);
  };

  const stale = !!analysis && analysis.of !== state;

  const element = (
    <>
      {open && doc && !editing && (
        <PreflightDialog
          own={own}
          chosen={chosen}
          onChoose={setChosen}
          onAnalyze={(profile, andFix) => void analyze(profile, andFix)}
          onNew={() => setEditing({ profile: { name: freeName("My profile", own), checks: {} }, replaces: null })}
          onCopy={(profile) => setEditing({ profile: { ...profile, name: freeName(`${profile.name} copy`, own) }, replaces: null })}
          onEdit={(profile) => setEditing({ profile, replaces: profile.name })}
          onDelete={(profile) => void deleteProfile(profile)}
          onImport={() => void importProfile()}
          onExport={(profile) => void exportProfile(profile)}
          progress={progress}
          onStop={() => (stop.current = true)}
          onClose={() => setOpen(false)}
        />
      )}
      {editing && (
        <ProfileEditor
          profile={editing.profile}
          taken={[...BUILT_IN, ...own].map((p) => p.name).filter((n) => n !== editing.replaces)}
          onSave={(profile) => {
            keep(editing.replaces ? own.map((p) => (p.name === editing.replaces ? profile : p)) : [...own, profile]);
            setChosen(profile.name);
            setEditing(null);
          }}
          onCancel={() => setEditing(null)}
        />
      )}
    </>
  );

  return {
    menu: [{ label: "Preflight…", description: "Check against print rules and correct problems", isDisabled: !doc || busy, onClick: () => setOpen(true) }],
    element,
    panels: doc
      ? [
          {
            id: PANEL,
            label: "Preflight",
            render: () => (
              <ResultsPanel
                result={analysis?.result ?? null}
                stale={stale}
                busy={busy || !!progress}
                fixes={analysis ? fixesFor(analysis.result, analysis.profile) : []}
                done={done}
                onAnalyze={() => analysis && void analyze(analysis.profile)}
                onChoose={() => setOpen(true)}
                onFix={(offered) => void fix(offered)}
                onPlace={place}
                onSave={(format) => void save(format)}
                onConvert={(standard) => void convert(standard)}
              />
            ),
          },
        ]
      : [],
    // The workspace turns the whole face of a page with the view, so the box is given as the page lies.
    pageLayer: (index: number, page: PageInfo) =>
      mark && mark.page === index && !stale ? (
        <svg className="preflight-mark" viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="none" aria-label="Location of the finding">
          <rect x={mark.box[0] - 2} y={mark.box[1] - 2} width={mark.box[2] - mark.box[0] + 4} height={mark.box[3] - mark.box[1] + 4} />
        </svg>
      ) : null,
  };
}
