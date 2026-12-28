/// Counting what the reader found, kept apart from the reader itself so that
/// the steps can be run without it.
import type { OcrPage } from "../engine/types";

export const countWords = (pages: OcrPage[]) => pages.reduce((sum, page) => sum + page.lines.reduce((n, line) => n + line.words.length, 0), 0);
