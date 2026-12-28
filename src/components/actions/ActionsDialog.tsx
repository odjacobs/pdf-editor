/// The list of actions: run one, make and change one's own, take them in and out as files.
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { Action } from "../../actions/types";
import "./actions.css";

export interface ActionsDialogProps {
  own: Action[];
  builtIn: Action[];
  /** What went wrong with the last thing asked for. */
  problem?: string;
  onRun: (action: Action) => void;
  onNew: () => void;
  onEdit: (action: Action) => void;
  onDuplicate: (action: Action) => void;
  onDelete: (action: Action) => void;
  onImport: () => void;
  onExport: (actions: Action[]) => void;
  onClose: () => void;
}

export function ActionsDialog({ own, builtIn, problem, onRun, onNew, onEdit, onDuplicate, onDelete, onImport, onExport, onClose }: ActionsDialogProps) {
  const rows = (actions: Action[]) =>
    actions.map((action) => (
      <li key={action.id} aria-label={action.name}>
        <div className="actions-name">
          <strong>{action.name}</strong>
          <span>{action.description}</span>
        </div>
        <div className="actions-buttons">
          <Button size="sm" variant="primary" label="Run…" onClick={() => onRun(action)} />
          {!action.builtIn && <Button size="sm" label="Edit…" onClick={() => onEdit(action)} />}
          <Button size="sm" label="Duplicate" onClick={() => onDuplicate(action)} />
          <Button size="sm" label="Export" onClick={() => onExport([action])} />
          {!action.builtIn && <Button size="sm" label="Delete" onClick={() => onDelete(action)} />}
        </div>
      </li>
    ));
  return (
    <Dialog isOpen purpose="info" width={720} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body organize-body">
        <DialogHeader title="Actions" />
        <h3>Your actions</h3>
        {own.length ? <ul className="actions-list">{rows(own)}</ul> : <p>You have no actions. Create an action, or duplicate a built-in action and change the copy.</p>}
        <h3>Built-in actions</h3>
        <ul className="actions-list">{rows(builtIn)}</ul>
        {problem && <p role="alert">{problem}</p>}
        <div className="modal-buttons">
          <span className="push-right">
            <Button label="New action…" onClick={onNew} />
          </span>
          <Button label="Import…" onClick={onImport} />
          <Button label="Export all" isDisabled={!own.length} onClick={() => onExport(own)} />
          <Button variant="primary" label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
