/// Signing with certificates and checking signatures. Only the desktop app
/// can do either: the private keys and the list of trusted authorities are
/// the system's, and are reached through native code (src-tauri/src/sign).
import type { Identity, NewIdentity, SignatureCheck, SignatureInfo } from "../engine/types";
import { isDesktop } from "./desktop";
import { chooseSaveTarget, type FileHandle, type NativeFile } from "./files";

/** Whether this build can sign and check signatures at all. */
export const canSign = isDesktop;

async function invoke<T>(command: string, args?: Record<string, unknown>) {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command, args);
}

/** Whether a file is one native code can sign where it lies. */
export const isSignable = (file: FileHandle | undefined): file is NativeFile => !!file && "id" in file;

/** The identities there are to sign with. */
export const listIdentities = (): Promise<Identity[]> => (isDesktop ? invoke<Identity[]>("sign_identities") : Promise.resolve([]));

/** Ask for a .pfx or .p12 file; its password is asked for next. Null when none was chosen. */
export const pickIdentityFile = (): Promise<NativeFile | null> => invoke<NativeFile | null>("pick_identity_file");

export const openIdentity = (file: NativeFile, password: string): Promise<Identity> => invoke<Identity>("sign_open_identity", { file: file.id, password });

/** Make a self-signed identity, asking where to keep its file. Null when the user backs out of that. */
export async function createIdentity(identity: NewIdentity, password: string): Promise<Identity | null> {
  const name = identity.name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "Digital ID";
  const dest = await chooseSaveTarget(`${name}.pfx`, true);
  if (!dest || !isSignable(dest as FileHandle)) return null;
  return invoke<Identity>("sign_create_identity", { new: identity, password, dest: (dest as NativeFile).id });
}

export const forgetIdentity = (id: string): Promise<void> => invoke<void>("sign_forget_identity", { id });

export interface Signed {
  /** The time a time authority vouched for, when one was asked. */
  timestamp: string | null;
  warnings: string[];
}

/** How an error begins when it was the time authority that failed: signing without a timestamp may still work. */
export const TIMESTAMP_FAILED = "TSA_FAILED";

/** Sign a file prepared for it, where it lies on disk. Nothing is written when it fails. */
export async function signFile(
  file: NativeFile,
  byteRange: [number, number, number, number],
  contents: { offset: number; length: number },
  identity: string,
  tsaUrl: string | null,
): Promise<Signed> {
  try {
    return await invoke<Signed>("sign_file", { file: file.id, byteRange, contents, identity, tsaUrl });
  } catch (err) {
    const why = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
    const stamp = /^No timestamp could be had: (.*?)\. Nothing was written/.exec(why);
    throw new Error(stamp ? `${TIMESTAMP_FAILED}: The timestamp authority gave no timestamp: ${stamp[1]}.` : why);
  }
}

/** Check one signature against the file as it lies on disk. */
export const checkSignature = (file: NativeFile, info: SignatureInfo): Promise<SignatureCheck> =>
  invoke<SignatureCheck>("sign_verify", { file: file.id, byteRange: info.byteRange, contents: Array.from(info.contents), subFilter: info.subFilter, date: info.date ?? null });
