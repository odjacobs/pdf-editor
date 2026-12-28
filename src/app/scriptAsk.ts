/// Calling the engine for something whose scripts may ask the user a question.
/// The engine cannot wait for anyone: a run that comes to a question it has no
/// answer for changes nothing and fails with the question, which is asked here,
/// and the call is made again with all the answers so far.
import { reason } from "./reason";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import { NEEDS_ANSWER, type ScriptAnswer, type ScriptQuestion } from "../engine/scripts-types";

/** The buttons of Acrobat's three kinds of question, by number; the last is what dismissing the dialog means. */
const BUTTONS: Record<1 | 2 | 3, [number, string][]> = {
  1: [[1, "OK"], [2, "Cancel"]],
  2: [[4, "Yes"], [3, "No"]],
  3: [[4, "Yes"], [3, "No"], [2, "Cancel"]],
};

async function put(dialogs: Dialogs, question: ScriptQuestion): Promise<ScriptAnswer> {
  const title = question.title || "A script in this document asks";
  if (question.kind === "response") return dialogs.askText({ title, message: question.message, label: "Answer", initial: question.initial });
  const buttons = BUTTONS[question.type];
  const chosen = await dialogs.choose({
    title,
    message: question.message,
    buttons: buttons.map(([id, label], i) => ({ id: String(id), label, kind: i ? undefined : ("primary" as const) })),
  });
  return chosen === null ? buttons[buttons.length - 1][0] : Number(chosen);
}

/** The call each engine's last one is waiting behind: one question is on screen at a time, and calls keep their order. */
const queues = new WeakMap<EngineClient, Promise<unknown>>();

export function asking<T>(engine: EngineClient, dialogs: Dialogs, call: () => Promise<T>): Promise<T> {
  const attempt = async () => {
    const answers: ScriptAnswer[] = [];
    for (;;) {
      // Posted together, so that nothing comes between: the answers are for this one call and no other,
      // even one that fails before it comes to a script.
      // A failure to arm is the engine's being closed, which the call itself reports; a tab being closed may
      // also end its engine before the disarming is answered.
      const arm = (given: ScriptAnswer[] | null) => void engine.call("setScriptAnswers", given).catch(() => undefined);
      arm(answers);
      const made = call();
      arm(null);
      try {
        return await made;
      } catch (err) {
        const message = reason(err);
        if (!message.startsWith(NEEDS_ANSWER)) throw err;
        answers.push(await put(dialogs, JSON.parse(message.slice(NEEDS_ANSWER.length)) as ScriptQuestion));
      }
    }
  };
  const result = (queues.get(engine) ?? Promise.resolve()).then(attempt);
  queues.set(engine, result.catch(() => undefined));
  return result;
}
