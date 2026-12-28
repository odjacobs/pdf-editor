import { Button } from "@astryxdesign/core/Button";
import "./scripts.css";

export interface Notice {
  id: number;
  title: string;
  message: string;
  action?: { label: string; run: () => void };
}

/** What scripts have to say, in the corner of the window until dismissed. */
export function Notices({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: number) => void }) {
  if (!notices.length) return null;
  return (
    <div className="scripts-notices">
      {notices.map((notice) => (
        <div key={notice.id} className="scripts-notice" role="alert">
          <strong>{notice.title}</strong>
          <p>{notice.message}</p>
          <div className="modal-buttons">
            {notice.action && <Button size="sm" label={notice.action.label} onClick={notice.action.run} />}
            <Button size="sm" label="Dismiss" onClick={() => onDismiss(notice.id)} />
          </div>
        </div>
      ))}
    </div>
  );
}
