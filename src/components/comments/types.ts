import type { PageComments } from "../../engine/types";

export type { CommentInfo, PageComments, ReplyInfo, Rgb } from "../../engine/types";

/** What the panel can ask for. All of it comes from the app. */
export interface CommentSource {
  /** Comments on `count` pages from `from`; pages with none are left out. */
  load(from: number, count: number): Promise<PageComments[]>;
  setText(page: number, id: number, text: string): Promise<void>;
  remove(page: number, id: number): Promise<void>;
  addReply(page: number, id: number, text: string): Promise<void>;
  setReply(page: number, replyId: number, text: string): Promise<void>;
  removeReply(page: number, replyId: number): Promise<void>;
}
