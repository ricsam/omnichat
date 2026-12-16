import { useState, type FormEvent } from "react";
import { WORKSPACE_DESCRIPTION_MAX } from "../shared/channels";
import type { Workspace } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { ErrorNotice, Modal } from "./ui";
import "./admin.css";

// Server administrators create workspaces; they become the primary owner.
export function CreateWorkspaceForm({
  onCreated,
  onCancel,
}: {
  onCreated: (workspace: Workspace) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const { workspace } = await api<{ workspace: Workspace }>(
        "/workspaces",
        json("POST", {
          name: String(form.get("name")).trim(),
          description: String(form.get("description")).trim(),
        }),
      );
      await onCreated(workspace);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }
  return (
    <form className="admin-form" onSubmit={(event) => void submit(event)}>
      <ErrorNotice message={error} />
      <label className="wide">
        Workspace name
        <input
          name="name"
          required
          autoFocus
          maxLength={100}
          autoComplete="off"
          placeholder="e.g. Design studio"
        />
      </label>
      <label className="wide">
        Description <span className="muted">(optional)</span>
        <textarea
          name="description"
          rows={3}
          maxLength={WORKSPACE_DESCRIPTION_MAX}
          placeholder="Who is it for?"
        />
      </label>
      <p className="muted">
        You'll be its primary owner. It starts with a #general channel that
        everyone who joins is added to.
      </p>
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button className="primary" disabled={busy}>
          {busy ? "Creating…" : "Create workspace"}
        </button>
      </div>
    </form>
  );
}

export default function CreateWorkspace({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (workspace: Workspace) => Promise<void> | void;
}) {
  return (
    <Modal title="Create a workspace" onClose={onClose}>
      <CreateWorkspaceForm onCreated={onCreated} onCancel={onClose} />
    </Modal>
  );
}
