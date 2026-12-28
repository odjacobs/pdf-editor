/// The sandbox scripts run in: QuickJS, a JavaScript engine of its own,
/// compiled to WebAssembly. What runs there has no network, no files, nothing
/// of the page or of Node: only the one function it is handed, which takes and
/// gives text. Script text is never given to the host's own engine.
///
/// The WebAssembly is loaded once, ahead of time (prepareScripts), since
/// everything the engine does is synchronous. A script that runs too long is
/// interrupted, and each sandbox has a memory and a stack limit. A script can
/// still get the WebAssembly module itself into a bad state (by overflowing
/// its own stack from inside a built-in function); a spare module is kept
/// loaded and takes over when that happens.
// The core and the one build of QuickJS that is used, not the "quickjs-emscripten" package: that one brings all its builds into the app.
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule } from "quickjs-emscripten-core";

const MEMORY_LIMIT = 32 << 20;
const STACK_LIMIT = 256 << 10;

export const NOT_READY = "The program cannot run scripts yet. The script engine is not ready.";

let ready: QuickJSWASMModule | null = null;
let spare: QuickJSWASMModule | null = null;
let loading: Promise<void> | null = null;
let wasmAt: string | undefined;

const load = () => newQuickJSWASMModuleFromVariant(wasmAt ? newVariant(RELEASE_SYNC, { wasmLocation: wasmAt }) : RELEASE_SYNC);

/**
 * Load the script engine; await it before anything that runs a script.
 * `wasmLocation` is where the WebAssembly file is served from, needed in the
 * built app and not under Node.
 */
export function prepareScripts(wasmLocation?: string): Promise<void> {
  wasmAt ??= wasmLocation;
  return (loading ??= Promise.all([load(), load()]).then(
    ([a, b]) => void ([ready, spare] = [a, b]),
    (err) => {
      loading = null;
      throw err;
    },
  ));
}

export const scriptsReady = () => ready !== null;

/** Give up on the module in use, which a script has upset, and take the spare. */
function replaceModule() {
  [ready, spare] = [spare, null];
  load().then(
    (module) => (ready ? (spare = module) : (ready = module)),
    () => (loading = null),
  );
}

/** One evaluation's outcome: the value as text, or what went wrong in words. */
export type Outcome = { ok: true; value: string } | { ok: false; error: string };

export interface Sandbox {
  /** Run code at the top level, with `this` the global object. */
  run(code: string, name: string, milliseconds: number): Outcome;
  /** Call one of the functions the setup code gave back, with text arguments; its result as text. */
  call(name: string, ...args: string[]): string;
  /** Interrupt the script that is running, as running out of time would; it cannot catch this. */
  stop(): void;
  dispose(): void;
  /** Set once the sandbox can no longer be used. */
  readonly broken: boolean;
}

/**
 * A new sandbox. `setup` is the source of a function which is given `host`
 * and returns an object of functions for this side to call.
 */
export function newSandbox(setup: string, host: (op: string, args: string) => string | undefined): Sandbox {
  if (!ready) throw new Error(NOT_READY);
  const runtime: QuickJSRuntime = ready.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  runtime.setMaxStackSize(STACK_LIMIT);
  let deadline = Infinity;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const vm: QuickJSContext = runtime.newContext();
  const handles = new Map<string, QuickJSHandle>();
  let broken = false;

  const fail = (err: unknown) => {
    // An error of the host's own came out of the WebAssembly: nothing in it can be trusted to be in order.
    if (!broken) replaceModule();
    broken = true;
    return err;
  };

  /** A guest error as words. */
  const words = (error: QuickJSHandle): string => {
    const dumped = error.consume((e) => vm.dump(e)) as unknown;
    if (dumped && typeof dumped === "object" && "message" in dumped) {
      const { name, message } = dumped as { name?: string; message?: unknown };
      if (name === "InternalError" && message === "interrupted") return "The script ran too long. The program stopped it.";
      if (name === "InternalError" && message === "out of memory") return "The script used too much memory. The program stopped it.";
      return `${name ?? "Error"}: ${String(message)}`;
    }
    return String(dumped);
  };

  /** Evaluate within the time limit; `use` is given the value's handle. */
  const limited = (milliseconds: number, evaluate: () => ReturnType<QuickJSContext["evalCode"]>, use: (value: QuickJSHandle) => string): Outcome => {
    deadline = Date.now() + milliseconds;
    try {
      const result = evaluate();
      if (result.error) return { ok: false, error: words(result.error) };
      return { ok: true, value: result.value.consume(use) };
    } catch (err) {
      fail(err);
      return { ok: false, error: "The program stopped the script. The script used more resources than the sandbox has." };
    } finally {
      deadline = Infinity;
    }
  };

  const text = (value: QuickJSHandle) => (vm.typeof(value) === "string" ? vm.getString(value) : "");

  const hostHandle = vm.newFunction("host", (op, args) => {
    const result = host(vm.getString(op), vm.getString(args));
    return result === undefined ? vm.undefined : vm.newString(result);
  });
  const made = vm.unwrapResult(vm.evalCode(setup, "setup.js"));
  const object = vm.unwrapResult(vm.callFunction(made, vm.undefined, hostHandle));
  for (const name of ["begin", "end", "show", "snapshot", "restore"]) handles.set(name, vm.getProp(object, name));
  object.dispose();
  made.dispose();
  hostHandle.dispose();

  return {
    get broken() {
      return broken;
    },
    run(code, name, milliseconds) {
      if (broken) return { ok: false, error: "The program had to restart the script engine." };
      return limited(
        milliseconds,
        () => vm.evalCode(code, name),
        (value) => {
          const shown = vm.unwrapResult(vm.callFunction(handles.get("show")!, vm.undefined, value));
          return shown.consume(text);
        },
      );
    },
    call(name, ...args) {
      if (broken) return "";
      const given = args.map((a) => vm.newString(a));
      try {
        const outcome = limited(1000, () => vm.callFunction(handles.get(name)!, vm.undefined, ...given), text);
        return outcome.ok ? outcome.value : "";
      } finally {
        if (!broken) for (const handle of given) handle.dispose();
      }
    },
    stop() {
      deadline = 0;
    },
    dispose() {
      // A broken sandbox is left to go with its module: freeing it would abort.
      if (broken) return;
      try {
        for (const handle of handles.values()) handle.dispose();
        vm.dispose();
        runtime.dispose();
      } catch (err) {
        fail(err);
      }
    },
  };
}
