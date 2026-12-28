# Wording guide: the program's text, after ASD-STE100 (Simplified Technical English)

The owner wants all text that a user of the program can read to "mostly conform" to ASD-STE100. This guide is the project's reading of that standard. Apply it to USER-FACING TEXT ONLY: labels, menu rows, descriptions, tooltips, dialog titles and messages, banners, notes, placeholders, accessible names, error messages that reach the user (including the text of `throw new Error("...")` in the engine and `Err(...)` strings on the Rust side that the UI shows), text the program writes into files for people to read (report headings, legends, log lines, cover pages). Do NOT change code comments, identifiers, file formats, keys, data values, PDF names, test descriptions, or anything a machine reads.

## Writing rules (apply these strictly)

1. One instruction for each sentence. Write instructions as commands: "Select a file." not "You should select a file" or "A file should be selected".
2. Use the active voice. "The program cannot read this file." not "This file cannot be read." In descriptive text the passive is permitted only when the doer is not known or not important, and then rarely.
3. Use only these verb forms: simple present, simple past, simple future ("will"), the command form, and the infinitive. Do not use the -ing form of a verb as a verb or a noun ("Saving…" becomes "The program saves the file…" only if a sentence is necessary; a progress label can be a noun phrase such as "Save in progress" or a short present-tense sentence such as "The program reads page 3 of 10."). Do not use "has been", "have been", "is being", "would", "could", "should", "might", "may". Use "can" for ability and permission, "must" for obligation, "will" for the future.
   - An -ing word is permitted when it is a technical name that the user knows as the name of a thing: "Lighting", "Printing" as a settings heading is NOT such a name (use "Print"); "Reading order" is a known accessibility term and is permitted; "Spacing", "Heading", "Rendering mode" are permitted names.
   - A past participle is permitted only as an adjective: "the selected pages", "a protected document".
4. Sentence length: 20 words at most for an instruction, 25 words at most for a description. If a sentence is longer, make two sentences.
5. One topic for each sentence. Put the condition first: "If the document has a password, type it." Put the reason after: "Save the document first, because its protection changed."
6. Use the articles ("the", "a", "an") and "this/these" in sentences. Do not drop small words to save space in sentences ("Could not open file" becomes "The program cannot open the file."). Labels on buttons, menu rows, tabs, column headings and field labels are not sentences: keep them short, without a final period, in sentence case ("Save a copy…", "Page range", "File name").
7. No contractions ("cannot", "do not", "it is"). No semicolons. No dashes to join clauses. No "e.g.", "i.e.", "etc.": write "for example", or give the list. No "and/or". Use parentheses rarely.
8. No idioms, no phrasal figures of speech, no humour. These current habits of the code base must go: "put right" (use "correct"), "worked out" (use "calculate"), "taken off"/"taken out" (use "remove"), "carried into/out" (use "export"/"copy"), "stands in the way" (use "prevents"), "in step with", "by itself" (use "automatically"), "for good" (use "permanently"), "held to", "gives way", "goes astray", "as it was" (use "does not change"), "looks as though".
9. One word for one thing, and one thing for one word. Use the term list below. Do not vary words for style.
10. Noun groups: three nouns together at most ("page number format" is the limit). If longer, use "of" or a hyphen-free rephrase.
11. Numbers as digits. Units after a space ("12 pt", "300 ppi", "5 MB"). Keys and menu paths exactly as shown on screen: "Protect > Protect with a password".
12. Errors and warnings: first say what occurred or what the program cannot do (present or simple past, active). Then, if there is something the user can do, a command. Example: "The document has protection. You cannot copy its content. To remove this limit, type the permissions password (Protect > Protect with a password)." Keep any text that code or tests match on purpose (error codes such as PASSWORD_REQUIRED, MISSING_GLYPHS:) unchanged.
13. Questions in dialogs are permitted and short: "Delete 3 pages?" Button labels are commands or "Cancel"/"OK"/"Close"/"Yes"/"No".
14. American spelling, as the standard uses: "color", "gray", "center", "analyze", "canceled", "dialog box", "check box". (The code mixes "colour" and "color" in user text now; make user text "color". Do not rename identifiers.)
15. Keep the ellipsis character "…" at the end of a menu row or button that opens a dialog box. Keep product and format names as they are (PDF, PDF/A, XFDF, Word, Excel, PowerPoint, U3D, PRC, JavaScript, Acrobat).

## Words

The full STE dictionary is not available to us, so apply its principle: prefer the short, common, literal word with one meaning. Use this table. Left: do not use in user text. Right: use.

| Do not use | Use |
|---|---|
| picture, photo, bitmap | image (a photograph is "photograph" only where the difference matters) |
| annotation, note, markup, remark | comment (the kinds keep their names: highlight, stamp, text box…) |
| display, present, reveal | show |
| choose, pick, opt | select |
| hit, press (a button), tap | click (a button); "press" is for keys only |
| enter, key in, input (verb) | type |
| erase, get rid of, discard, drop, strip, take out, take off | delete (a thing the user made or the document holds: pages, comments, fields) or remove (a property or state: protection, a filter, hidden data) |
| put, place (verb), lay | add, insert (between other things), or move, as the meaning is |
| make (a file, a field), build, generate, produce | create |
| change (preferred), amend, alter, modify, edit (verb) | change; "edit" only in the names of tools and menus already called Edit |
| put right, fix, repair, mend, cure | correct (the preflight feature name "fix-up" becomes "correction") |
| work out, compute, figure | calculate |
| look for, hunt, seek | find (the feature is "Find"; "search" only as the noun for the panel "Search") |
| start up, launch, kick off, begin | start |
| end, finish, complete (verb), terminate, quit | stop (an operation) or close (a window, a document); "complete" as adjective is fine |
| carry on, proceed, go on | continue |
| allow, permit, enable, let | let (a person do something); "turn on / turn off" for a setting |
| disable, switch off | turn off |
| ensure, verify, confirm, check (verb) | make sure; "do a check" / "examine" for inspections; a "check" (noun) is fine |
| need, require, want | "is necessary", "must" |
| wrong, bad, invalid, illegal | incorrect; "not valid" for signatures and certificates |
| broken, corrupt, damaged | damaged |
| big, huge / little, tiny | large / small |
| about, around, roughly | approximately |
| whether | if |
| since, as (for reason) | because |
| once, as soon as | when, after |
| though, although, however | but |
| which (restrictive) | that |
| keep (preserve) | keep is fine; "retain", "preserve" are not |
| turn (rotate), spin | rotate (pages, views, models); "turn on/off" is for settings only |
| shrink, reduce, cut down, bring down, make smaller | decrease (the feature name stays "Reduce file size" → rename to "Decrease file size") |
| grow, raise, enlarge | increase |
| scanned pages "read" by OCR, "recognize" | "find text in" / the feature name: "Recognize text (OCR)" is a known name and stays |
| reader (a person) | user, or "person who reads the document" |
| the app, the application, we, I | the program (avoid naming the doer when a command form works) |
| please, sorry, simply, just, easily, very, really | (delete) |
| may, might, could, should, would | can, must, will (see rule 3) |
| got, gotten, get (obtain) | get is fine for "get data"; otherwise "receive", "find" |
| via, per, vs | through / with, for each, compared with |
| thing, stuff, item (vague) | the specific noun |
| okay, OK in sentences | "OK" only as a button label |

Technical names (use exactly, one meaning each): document (the open PDF), file (a thing on disk or inside a portfolio), page, page range, comment, reply, form field, field, check box, radio button, list box, drop-down list, button, bookmark, link, layer, attachment, signature, certificate, timestamp, password, permissions password, open password, protection, redaction mark, hidden data, image, text, font, color, stamp, watermark, header, footer, background, Bates number, page label, tag, tag tree, alternate text, reading order, artifact, preflight, profile, finding, correction, action, step, log, script, console, trigger, portfolio, folder, column, clip, video, sound, poster, 3D model, view, part, cross section, measurement, panel, dialog box, menu, toolbar, tool, tab (a document tab), zoom, undo step.

Technical verbs (permitted as they are): open, close, save, print, click, double-click, drag, drop, type, scroll, zoom, select, clear (a check box, a selection), copy, cut, paste, undo, redo, delete, remove, add, insert, move, rotate, crop, resize, export, import, convert, compare, find, replace, sign, redact, flatten, embed, extract, combine, split, tag, analyze, calculate, validate (a signature only), encrypt, download, upload, play, pause, run (a script, an action), cancel, apply, reset, sort, filter, show, hide, expand, collapse, measure.

If you must use a word that is in neither list, prefer the plainest literal word and use it the same way everywhere in your area. List any new term you introduce in your report so that other areas can match it.

## Examples (before → after)

- "Could not open the file" → "The program cannot open the file."
- "Rewrite the file, leaving out what is no longer used" → "Write the file again without unused data."
- "Make scanned pages searchable" → "Find the text in scanned pages."
- "See what takes up the room, and save a smaller copy" → "See the size of each part of the file. Save a smaller copy."
- "For keeping, or for a print shop" → "For archives or for print production."
- "Remove what is marked, for good" → "Permanently remove the marked content."
- "Comments you add are not signed yet" → "Your comments do not show a name."
- "This document is protected, and copying from it is not allowed. With its permissions password (Protect, Protect with a password) that can be lifted." → "The document has protection. You cannot copy its content. To remove this limit, type the permissions password (Protect > Protect with a password)."
- "Reading… 3 of 10" → "Page 3 of 10"
- "Nothing found" → "The program found no results."
- "Are you sure you want to delete these pages? This can't be undone." → "Delete these 3 pages? You cannot undo this."
- "Save the document before converting it: its protection has been changed and not yet saved" → "Save the document first. Its protection changed after the last save."

## How to work

- Find every user-facing string in your area (search for label, title, message, description, placeholder, tooltip, aria-label, text between JSX tags, template strings in JSX, strings passed to dialogs/banners/told()/notify(), `throw new Error(`, strings returned as reasons or notes in results, report and log text).
- Rewrite each to this guide. Keep meaning exact: do not make a warning weaker or a claim stronger. Keep placeholders, counts and plural logic working. Where a sentence was packed with several facts, split it into sentences; if the UI element is a one-line label and cannot hold them, keep the label short and move the rest to the description or message if one exists.
- Tests and browser specs match on this text. Update the tests and specs IN YOUR AREA that assert on text you changed (prefer keeping regular expressions specific). Do not weaken a test to make it pass: change only the expected text.
- Text you change that tests or specs OUTSIDE your area may match (shared menu rows, tool names, common error messages): list every such old → new pair in your report, so that the coordinator can update the others.
- Do not change behaviour, layout code, or anything not text. Do not touch code comments.
