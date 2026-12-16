import { useId, useRef, useState } from "react";
import {
  Building2,
  Check,
  ChevronDown,
  Hash,
  LogOut,
  Plus,
  Server,
  ShieldCheck,
} from "lucide-react";
import {
  canBrowseChannels,
  canLeaveWorkspace,
  canManageMembers,
  roleLabel,
} from "../shared/permissions";
import type { Conversation, User, Workspace } from "../shared/types";
import { workspaceActivity, workspaceActor } from "./workspaces";

export type WorkspaceMenuAction =
  "browse" | "adminMembers" | "newWorkspace" | "people";

const activityLabel = ({
  mentions,
  unread,
}: ReturnType<typeof workspaceActivity>) =>
  mentions
    ? `${mentions} ${mentions === 1 ? "mention" : "mentions"}`
    : unread
      ? "Unread messages"
      : undefined;

// The workspace name at the top of the sidebar opens this menu: the
// workspace, switching to another, joining open ones and administration.
export default function WorkspaceMenu({
  workspace,
  workspaces,
  joinable,
  conversations,
  user,
  onAction,
  onWorkspace,
  onJoin,
  onLeave,
}: {
  workspace?: Workspace;
  workspaces: Workspace[];
  joinable: Workspace[];
  // Every workspace's conversations, for their unread badges.
  conversations: Conversation[];
  user: User;
  onAction: (action: WorkspaceMenuAction) => void;
  onWorkspace: (id: string) => void;
  onJoin: (id: string) => Promise<void>;
  onLeave: (id: string) => Promise<void>;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const actor = workspaceActor(user, workspace);
  const serverAdmin = user.role === "admin";
  function run(action: () => void) {
    menu.current?.hidePopover();
    action();
  }
  async function change(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
      menu.current?.hidePopover();
    } finally {
      setBusy(false);
    }
  }
  // Other workspaces that need attention mark the button too.
  let mentions = 0;
  let unread = false;
  for (const other of workspaces) {
    if (other.id === workspace?.id) continue;
    const activity = workspaceActivity(conversations, other.id);
    mentions += activity.mentions;
    unread ||= activity.unread;
  }
  return (
    <>
      <button
        className="workspace-name"
        aria-label="Workspace menu"
        aria-description={
          [
            workspace?.name,
            activityLabel({ mentions, unread }) &&
              `${activityLabel({ mentions, unread })} in other workspaces`,
          ]
            .filter(Boolean)
            .join(", ") || undefined
        }
        title={workspace?.name ?? "Workspaces"}
        popoverTarget={id}
      >
        <span>{workspace?.name ?? "Workspaces"}</span>
        {mentions > 0 ? (
          <b className="mention-count" aria-hidden="true">
            @{mentions}
          </b>
        ) : (
          unread && <i className="workspace-dot" aria-hidden="true" />
        )}
        <ChevronDown size={16} />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="group"
        className="workspace-menu"
        aria-label="Workspace menu"
      >
        {workspace && (
          <>
            <div className="workspace-summary">
              <strong>{workspace.name}</strong>
              {workspace.role && (
                <span>
                  Your role:{" "}
                  {roleLabel(
                    workspace.role,
                    workspace.primaryOwnerId === user.id,
                  )}
                </span>
              )}
              <span>
                {workspace.memberCount}{" "}
                {workspace.memberCount === 1 ? "member" : "members"}
              </span>
            </div>
            {canBrowseChannels(actor) && (
              <button onClick={() => run(() => onAction("browse"))}>
                <Hash size={16} /> Browse channels
              </button>
            )}
            {canManageMembers(actor) && (
              <button onClick={() => run(() => onAction("adminMembers"))}>
                <ShieldCheck size={16} /> Workspace administration
              </button>
            )}
            {canLeaveWorkspace(actor) && (
              <button
                className="danger"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      `Leave ${workspace.name}? You'll leave its channels and lose access to its conversations until someone adds you again.`,
                    )
                  )
                    void change(() => onLeave(workspace.id));
                }}
              >
                <LogOut size={16} /> Leave workspace
              </button>
            )}
          </>
        )}
        <div
          className="workspace-switcher"
          role="group"
          aria-labelledby={`${id}-workspaces`}
        >
          <h4 id={`${id}-workspaces`}>Workspaces</h4>
          {workspaces.map((other) => {
            const current = other.id === workspace?.id;
            const activity = workspaceActivity(conversations, other.id);
            return (
              <button
                key={other.id}
                aria-label={other.name}
                aria-description={activityLabel(activity)}
                aria-current={current ? "true" : undefined}
                onClick={() => run(() => onWorkspace(other.id))}
              >
                <Building2 size={16} />
                <span>{other.name}</span>
                {activity.mentions > 0 ? (
                  <b className="mention-count">@{activity.mentions}</b>
                ) : (
                  activity.unread && <i className="workspace-dot" />
                )}
                {current && <Check size={16} className="workspace-check" />}
              </button>
            );
          })}
          {joinable.map((other) => (
            <button
              key={other.id}
              disabled={busy}
              onClick={() => void change(() => onJoin(other.id))}
            >
              <Plus size={16} />
              <span>Join {other.name}</span>
            </button>
          ))}
        </div>
        {serverAdmin && (
          <div className="workspace-menu-admin">
            <button onClick={() => run(() => onAction("newWorkspace"))}>
              <Plus size={16} /> Create a workspace
            </button>
            <button onClick={() => run(() => onAction("people"))}>
              <Server size={16} /> Server administration
            </button>
          </div>
        )}
      </div>
    </>
  );
}
