import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Archive,
  Ellipsis,
  Hash,
  LockKeyhole,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Users,
} from "lucide-react";
import { channelNameProblem } from "../shared/channels";
import {
  assignableRoles,
  canDeleteWorkspace,
  canEditWorkspace,
  canEditWorkspacePermissions,
  canRemoveMember,
  canSetRole,
  canTransferOwnership,
  roleLabel,
  workspaceRoles,
  type Actor,
  type Target,
} from "../shared/permissions";
import type {
  Conversation,
  JoinMode,
  PermissionLevel,
  User,
  Workspace,
  WorkspaceMember,
} from "../shared/types";
import { WORKSPACE_DESCRIPTION_MAX } from "../shared/channels";
import { api, errorMessage, json } from "./api";
import { ChannelNameField } from "./ChannelSettings";
import { findPeople } from "./search";
import { Avatar, ErrorNotice, Modal, TypedConfirmation } from "./ui";
import { abilitiesFor, browseChannels, workspaceActor } from "./workspaces";
import "./admin.css";

export type WorkspaceAdminTab = "members" | "channels" | "settings";

const withArticle = (text: string) =>
  `${/^[aeiou]/i.test(text) ? "an" : "a"} ${text}`;

const joinModes: Record<JoinMode, string> = {
  invite: "Only people owners and admins add",
  open: "Anyone with an account on this server",
};
const creators: Record<PermissionLevel, string> = {
  members: "Everyone except guests",
  admins: "Only owners and admins",
};
const archivers: Record<PermissionLevel, string> = {
  members: "Any member of the channel",
  admins: "Only channel managers, owners and admins",
};

// Results of the last change, shown above every tab.
interface Feedback {
  error: string;
  notice: string;
}
type Act = (
  path: string,
  init: RequestInit,
  message: string,
) => Promise<boolean>;

// Owners and admins manage a workspace's people, channels and settings here,
// with the actions shared/permissions.ts allows them.
export default function WorkspaceAdmin({
  workspace,
  tab,
  setTab,
  user,
  conversations,
  onClose,
  onChanged,
  onOpenChannel,
  onChannelGone,
  onDeleted,
}: {
  workspace: Workspace;
  tab: WorkspaceAdminTab;
  setTab: (tab: WorkspaceAdminTab) => void;
  user: User;
  conversations: Conversation[];
  onClose: () => void;
  onChanged: () => Promise<void>;
  onOpenChannel: (conversation: Conversation) => void;
  // A channel was deleted.
  onChannelGone: (id: string) => void;
  // The workspace was deleted.
  onDeleted: () => Promise<void>;
}) {
  const actor = workspaceActor(user, workspace);
  const [feedback, setFeedback] = useState<Feedback>({
    error: "",
    notice: "",
  });
  const [busy, setBusy] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (feedback.error || feedback.notice)
      top.current?.scrollIntoView({ block: "nearest" });
  }, [feedback]);
  // Run a change, then refresh what it affects. Errors stay on screen.
  const act: Act = async (path, init, message) => {
    setBusy(true);
    setFeedback({ error: "", notice: "" });
    try {
      await api(path, init);
      await onChanged();
      setFeedback({ error: "", notice: message });
      return true;
    } catch (e) {
      setFeedback({ error: errorMessage(e), notice: "" });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const tabs = [
    { id: "members", label: "Members", Icon: Users },
    { id: "channels", label: "Channels", Icon: Hash },
    { id: "settings", label: "Settings", Icon: Settings2 },
  ] as const;
  return (
    <Modal
      wide
      title="Workspace administration"
      subtitle={workspace.name}
      onClose={onClose}
    >
      <div className="admin-panel">
        <div className="tabs">
          {tabs.map(({ id, label, Icon }) => (
            <button
              key={id}
              className={tab === id ? "active" : ""}
              aria-pressed={tab === id}
              disabled={busy}
              onClick={() => {
                if (tab === id) return;
                setFeedback({ error: "", notice: "" });
                setTab(id);
              }}
            >
              <Icon size={17} /> {label}
            </button>
          ))}
        </div>
        <div ref={top}>
          <ErrorNotice message={feedback.error} />
          {feedback.notice && (
            <p className="success-notice" role="status">
              {feedback.notice}
            </p>
          )}
        </div>
        {tab === "members" ? (
          <MembersTab
            workspace={workspace}
            actor={actor}
            conversations={conversations}
            busy={busy}
            setBusy={setBusy}
            setFeedback={setFeedback}
            act={act}
            onChanged={onChanged}
          />
        ) : tab === "channels" ? (
          <ChannelsTab
            workspace={workspace}
            actor={actor}
            conversations={conversations}
            busy={busy}
            act={act}
            onOpen={onOpenChannel}
            onGone={onChannelGone}
          />
        ) : (
          <SettingsTab
            key={[
              workspace.id,
              workspace.name,
              workspace.description,
              workspace.joinMode,
              workspace.channelCreation,
              workspace.channelArchiving,
              workspace.defaultForNewAccounts,
            ].join("\n")}
            workspace={workspace}
            actor={actor}
            busy={busy}
            setBusy={setBusy}
            setFeedback={setFeedback}
            act={act}
            onDeleted={onDeleted}
          />
        )}
      </div>
    </Modal>
  );
}

interface TabProps {
  workspace: Workspace;
  actor: Actor;
  busy: boolean;
  act: Act;
}

function MembersTab({
  workspace,
  actor,
  conversations,
  busy,
  setBusy,
  setFeedback,
  act,
  onChanged,
}: TabProps & {
  conversations: Conversation[];
  setBusy: (busy: boolean) => void;
  setFeedback: (feedback: Feedback) => void;
  onChanged: () => Promise<void>;
}) {
  const [members, setMembers] = useState<WorkspaceMember[]>();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const current = ++generation.current;
    const result = await api<{ members: WorkspaceMember[] }>(
      `/workspaces/${workspace.id}/members`,
    );
    if (current === generation.current) setMembers(result.members);
  }, [workspace.id]);
  // The directory reloads on every change to the workspace, ours included.
  useEffect(() => {
    void load().catch((e) =>
      setFeedback({ error: errorMessage(e), notice: "" }),
    );
  }, [load, workspace, setFeedback]);
  const change: Act = async (path, init, message) => {
    const done = await act(path, init, message);
    if (done) await load().catch(() => {});
    return done;
  };
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim();
    setBusy(true);
    setFeedback({ error: "", notice: "" });
    try {
      const { member, created } = await api<{
        member: WorkspaceMember;
        created: boolean;
      }>(
        `/workspaces/${workspace.id}/members`,
        json("POST", {
          email: text("email"),
          role: text("role"),
          ...(text("name") ? { name: text("name") } : {}),
          ...(form.get("password") ? { password: form.get("password") } : {}),
          channelIds: form.getAll("channelIds"),
        }),
      );
      setAdding(false);
      await Promise.all([load(), onChanged()]);
      setFeedback({
        error: "",
        notice: created
          ? `Account created and added to ${workspace.name}.`
          : `${member.name} added to ${workspace.name}.`,
      });
    } catch (e) {
      setFeedback({ error: errorMessage(e), notice: "" });
    } finally {
      setBusy(false);
    }
  }
  if (adding)
    return (
      <AddMemberForm
        workspace={workspace}
        actor={actor}
        conversations={conversations}
        busy={busy}
        onSubmit={(event) => void add(event)}
        onCancel={() => setAdding(false)}
      />
    );
  const shown = findPeople(members ?? [], query);
  const target = (member: WorkspaceMember): Target => ({
    id: member.id,
    role: member.workspaceRole,
    primaryOwner: member.id === workspace.primaryOwnerId,
  });
  return (
    <>
      <div className="admin-top">
        <h3>
          Members <span>{members?.length ?? workspace.memberCount}</span>
        </h3>
        <button
          className="primary small"
          disabled={busy}
          onClick={() => {
            setFeedback({ error: "", notice: "" });
            setAdding(true);
          }}
        >
          <Plus size={17} /> Add people
        </button>
      </div>
      <div className="library-search admin-search">
        <Search size={18} aria-hidden />
        <input
          type="search"
          placeholder="Search members"
          aria-label="Search members"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              setQuery("");
            }
          }}
        />
      </div>
      {!members ? (
        <p className="muted" role="status">
          Loading members…
        </p>
      ) : (
        <ul className="people-list">
          {shown.map((member) => {
            const you = member.id === actor.id;
            const primary = member.id === workspace.primaryOwnerId;
            const roles = workspaceRoles.filter((next) =>
              canSetRole(actor, target(member), next),
            );
            const transfer =
              canTransferOwnership(actor) &&
              !you &&
              !primary &&
              member.workspaceRole !== "guest" &&
              !member.disabled;
            const remove = canRemoveMember(actor, target(member));
            const menuId = `workspace-member-${member.id}`;
            const path = `/workspaces/${workspace.id}/members/${member.id}`;
            return (
              <li className="person-row" key={member.id}>
                <Avatar
                  name={member.name}
                  portrait={member.portrait}
                  size={38}
                />
                <div className="person-info">
                  <strong>
                    {member.name}
                    {you && <small> (you)</small>}
                  </strong>
                  <p>{member.email}</p>
                </div>
                <div className="member-badges">
                  <span
                    className={`admin-badge${member.workspaceRole === "owner" || member.workspaceRole === "admin" ? " admin-role" : ""}`}
                  >
                    {roleLabel(member.workspaceRole, primary)}
                  </span>
                  {member.disabled && (
                    <span className="admin-badge suspended">Suspended</span>
                  )}
                  {member.role === "admin" && (
                    <span className="admin-badge">
                      <ShieldCheck size={14} /> Server admin
                    </span>
                  )}
                </div>
                {(roles.length > 0 || transfer || remove) && (
                  <>
                    <button
                      className="icon-button"
                      popoverTarget={menuId}
                      aria-label={`Member options for ${member.name}`}
                      disabled={busy}
                    >
                      <Ellipsis size={19} />
                    </button>
                    <div className="person-menu" id={menuId} popover="auto">
                      {roles.map((next) => (
                        <button
                          key={next}
                          className="text-button"
                          popoverTarget={menuId}
                          popoverTargetAction="hide"
                          onClick={() =>
                            void change(
                              path,
                              json("PATCH", { role: next }),
                              `${member.name} is now ${withArticle(roleLabel(next).toLowerCase())}.`,
                            )
                          }
                        >
                          Make {roleLabel(next).toLowerCase()}
                        </button>
                      ))}
                      {transfer && (
                        <button
                          className="text-button"
                          popoverTarget={menuId}
                          popoverTargetAction="hide"
                          onClick={() => {
                            if (
                              window.confirm(
                                `Make ${member.name} the primary owner of ${workspace.name}? The current primary owner stays an owner.`,
                              )
                            )
                              void change(
                                `/workspaces/${workspace.id}`,
                                json("PATCH", { primaryOwnerId: member.id }),
                                `${member.name} is now the primary owner.`,
                              );
                          }}
                        >
                          Make primary owner
                        </button>
                      )}
                      {remove && (
                        <button
                          className="text-button danger"
                          popoverTarget={menuId}
                          popoverTargetAction="hide"
                          onClick={() => {
                            if (
                              window.confirm(
                                `Remove ${member.name} from ${workspace.name}? They leave its channels and lose access to its conversations.`,
                              )
                            )
                              void change(
                                path,
                                json("DELETE"),
                                `${member.name} removed from ${workspace.name}.`,
                              );
                          }}
                        >
                          Remove from workspace
                        </button>
                      )}
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {members && query.trim() && !shown.length && (
        <p className="muted member-empty" role="status">
          No members match “{query.trim()}”.
        </p>
      )}
    </>
  );
}

function AddMemberForm({
  workspace,
  actor,
  conversations,
  busy,
  onSubmit,
  onCancel,
}: {
  workspace: Workspace;
  actor: Actor;
  conversations: Conversation[];
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const help = useId();
  const roles = assignableRoles(actor);
  // Public channels, and private ones the adder is in.
  const channels = browseChannels(conversations, workspace.id, "", false);
  return (
    <form className="admin-form" onSubmit={onSubmit}>
      <h3>Add people to {workspace.name}</h3>
      <label>
        Email
        <input
          name="email"
          type="email"
          required
          autoFocus
          autoComplete="off"
        />
      </label>
      <label>
        Role
        <select name="role" defaultValue="member">
          {roles.map((role) => (
            <option key={role} value={role}>
              {roleLabel(role)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Full name
        <input
          name="name"
          maxLength={100}
          autoComplete="off"
          aria-describedby={help}
        />
      </label>
      <label>
        Initial password
        <input
          name="password"
          type="password"
          minLength={12}
          maxLength={128}
          placeholder="At least 12 characters"
          autoComplete="new-password"
          aria-describedby={help}
        />
      </label>
      <p className="muted field-note" id={help}>
        Only needed when this email has no account yet.
      </p>
      {channels.length > 0 && (
        <fieldset className="channel-picks">
          <legend>
            Channels <span className="muted">(optional)</span>
          </legend>
          {channels.map((c) => (
            <label key={c.id} className="checkbox-label">
              <input type="checkbox" name="channelIds" value={c.id} />
              {c.private ? <LockKeyhole size={15} /> : <Hash size={16} />}
              {c.name}
              {c.defaultChannel && <small className="muted">Default</small>}
            </label>
          ))}
          <p className="muted">
            Members also join the default channels. Guests only see the channels
            you add them to.
          </p>
        </fieldset>
      )}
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
          Add person
        </button>
      </div>
    </form>
  );
}

function ChannelsTab({
  workspace,
  actor,
  conversations,
  busy,
  act,
  onOpen,
  onGone,
}: TabProps & {
  conversations: Conversation[];
  onOpen: (conversation: Conversation) => void;
  onGone: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [editing, setEditing] = useState<{
    kind: "rename" | "delete";
    channel: Conversation;
  }>();
  const [name, setName] = useState("");
  if (editing?.kind === "delete") {
    const c = editing.channel;
    return (
      <TypedConfirmation
        title={`Delete #${c.name}?`}
        description="This permanently deletes the channel with its messages and files, for everyone. You can archive it instead to keep its history."
        expected={c.name}
        label="Type the channel name to confirm"
        action="Delete channel"
        busy={busy}
        onCancel={() => setEditing(undefined)}
        onConfirm={() =>
          void act(
            `/conversations/${c.id}`,
            json("DELETE"),
            `#${c.name} deleted.`,
          ).then((done) => {
            if (!done) return;
            setEditing(undefined);
            onGone(c.id);
          })
        }
      />
    );
  }
  if (editing?.kind === "rename") {
    const c = editing.channel;
    const changed = name !== c.name;
    const valid = !channelNameProblem(name);
    return (
      <form
        className="admin-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (changed && valid)
            void act(
              `/conversations/${c.id}`,
              json("PATCH", { name }),
              `#${c.name} renamed to #${name}.`,
            ).then((done) => done && setEditing(undefined));
        }}
      >
        <h3>Rename #{c.name}</h3>
        <div className="wide">
          <ChannelNameField
            value={name}
            onChange={setName}
            touched={changed}
            autoFocus
            label="New name"
          />
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => setEditing(undefined)}
          >
            Cancel
          </button>
          <button className="primary" disabled={busy || !changed || !valid}>
            Save name
          </button>
        </div>
      </form>
    );
  }
  const channels = browseChannels(conversations, workspace.id, query, archived);
  return (
    <>
      <div className="admin-top">
        <h3>
          Channels <span>{channels.length}</span>
        </h3>
        <label className="checkbox-label admin-filter">
          <input
            type="checkbox"
            checked={archived}
            onChange={(event) => setArchived(event.target.checked)}
          />
          Show archived
        </label>
      </div>
      <div className="library-search admin-search">
        <Search size={18} aria-hidden />
        <input
          type="search"
          placeholder="Search channels"
          aria-label="Search channels"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              setQuery("");
            }
          }}
        />
      </div>
      <ul className="people-list">
        {channels.map((c) => {
          const can = abilitiesFor(actor, c, workspace);
          const menuId = `workspace-channel-${c.id}`;
          const path = `/conversations/${c.id}`;
          const members = c.memberIds.length;
          return (
            <li className="person-row channel-admin-row" key={c.id}>
              <span className="channel-icon" aria-hidden="true">
                {c.archived ? (
                  <Archive size={18} />
                ) : c.private ? (
                  <LockKeyhole size={17} />
                ) : (
                  <Hash size={19} />
                )}
              </span>
              <div className="person-info">
                <strong>{c.name}</strong>
                <p>
                  {members} {members === 1 ? "member" : "members"}
                </p>
              </div>
              <div className="member-badges">
                {c.defaultChannel && (
                  <span className="admin-badge admin-role">Default</span>
                )}
                {c.archived && <span className="admin-badge">Archived</span>}
                {c.private && <span className="admin-badge">Private</span>}
              </div>
              <button
                className="icon-button"
                popoverTarget={menuId}
                aria-label={`Channel options for ${c.name}`}
                disabled={busy}
              >
                <Ellipsis size={19} />
              </button>
              <div className="person-menu" id={menuId} popover="auto">
                {can.rename && (
                  <MenuItem
                    menu={menuId}
                    onClick={() => {
                      setName(c.name);
                      setEditing({ kind: "rename", channel: c });
                    }}
                  >
                    Rename…
                  </MenuItem>
                )}
                {can.makePrivate && (
                  <MenuItem
                    menu={menuId}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Make #${c.name} private? Only its members will see it and its history from now on.`,
                        )
                      )
                        void act(
                          path,
                          json("PATCH", { private: true }),
                          `#${c.name} is private.`,
                        );
                    }}
                  >
                    Make private
                  </MenuItem>
                )}
                {can.makePublic && (
                  <MenuItem
                    menu={menuId}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Make #${c.name} public? Everyone in ${workspace.name} will be able to find it and read its whole history.`,
                        )
                      )
                        void act(
                          path,
                          json("PATCH", { private: false }),
                          `#${c.name} is public.`,
                        );
                    }}
                  >
                    Make public
                  </MenuItem>
                )}
                {can.setDefault && (
                  <MenuItem
                    menu={menuId}
                    onClick={() =>
                      void act(
                        path,
                        json("PATCH", { defaultChannel: !c.defaultChannel }),
                        c.defaultChannel
                          ? `#${c.name} is no longer a default channel.`
                          : `New members will join #${c.name}.`,
                      )
                    }
                  >
                    {c.defaultChannel
                      ? "Remove from default channels"
                      : "Make default channel"}
                  </MenuItem>
                )}
                {can.archive && (
                  <MenuItem
                    menu={menuId}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Archive #${c.name}? Nobody can post in it until it's unarchived.`,
                        )
                      )
                        void act(
                          `${path}/archive`,
                          json("POST"),
                          `#${c.name} archived.`,
                        );
                    }}
                  >
                    Archive
                  </MenuItem>
                )}
                {can.unarchive && (
                  <MenuItem
                    menu={menuId}
                    onClick={() =>
                      void act(
                        `${path}/unarchive`,
                        json("POST"),
                        `#${c.name} unarchived.`,
                      )
                    }
                  >
                    Unarchive
                  </MenuItem>
                )}
                {can.delete && (
                  <MenuItem
                    menu={menuId}
                    danger
                    onClick={() => setEditing({ kind: "delete", channel: c })}
                  >
                    Delete…
                  </MenuItem>
                )}
                <MenuItem menu={menuId} onClick={() => onOpen(c)}>
                  Open
                </MenuItem>
              </div>
            </li>
          );
        })}
      </ul>
      {!channels.length && (
        <p className="muted member-empty" role="status">
          {query.trim()
            ? `No channels match “${query.trim()}”.`
            : "No channels yet."}
        </p>
      )}
    </>
  );
}

function MenuItem({
  menu,
  danger = false,
  onClick,
  children,
}: {
  menu: string;
  danger?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      className={danger ? "text-button danger" : "text-button"}
      popoverTarget={menu}
      popoverTargetAction="hide"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function SettingsTab({
  workspace,
  actor,
  busy,
  setBusy,
  setFeedback,
  act,
  onDeleted,
}: TabProps & {
  setBusy: (busy: boolean) => void;
  setFeedback: (feedback: Feedback) => void;
  onDeleted: () => Promise<void>;
}) {
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const details = canEditWorkspace(actor);
  const permissions = canEditWorkspacePermissions(actor);
  const help = useId();
  if (deleting)
    return (
      <TypedConfirmation
        title={`Delete ${workspace.name}?`}
        description="This permanently deletes the workspace with all its channels, messages and files. People keep their accounts and their other workspaces."
        expected={workspace.name}
        label="Type the workspace name to confirm"
        action="Delete workspace"
        busy={busy}
        error={deleteError}
        onCancel={() => {
          setDeleting(false);
          setDeleteError("");
        }}
        onConfirm={async () => {
          setBusy(true);
          setDeleteError("");
          try {
            await api(`/workspaces/${workspace.id}`, json("DELETE"));
            await onDeleted();
          } catch (e) {
            // The server keeps its last workspace and says so.
            setDeleteError(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const changes: Partial<Workspace> = {};
    const text = (key: string) => String(form.get(key) ?? "").trim();
    if (details) {
      if (text("name") !== workspace.name) changes.name = text("name");
      if (text("description") !== workspace.description)
        changes.description = text("description");
    }
    if (permissions) {
      const joinMode = form.get("joinMode") as JoinMode;
      const channelCreation = form.get("channelCreation") as PermissionLevel;
      const channelArchiving = form.get("channelArchiving") as PermissionLevel;
      if (joinMode !== workspace.joinMode) changes.joinMode = joinMode;
      if (channelCreation !== workspace.channelCreation)
        changes.channelCreation = channelCreation;
      if (channelArchiving !== workspace.channelArchiving)
        changes.channelArchiving = channelArchiving;
    }
    if (actor.serverAdmin) {
      const automatic = form.get("defaultForNewAccounts") === "on";
      if (automatic !== workspace.defaultForNewAccounts)
        changes.defaultForNewAccounts = automatic;
    }
    if (!Object.keys(changes).length) {
      setFeedback({ error: "", notice: "Nothing to save." });
      return;
    }
    void act(
      `/workspaces/${workspace.id}`,
      json("PATCH", changes),
      "Settings saved.",
    );
  }
  return (
    <>
      <form className="admin-form" onSubmit={save}>
        <label className="wide">
          Workspace name
          <input
            name="name"
            required
            maxLength={100}
            disabled={!details}
            defaultValue={workspace.name}
          />
        </label>
        <label className="wide">
          Description
          <textarea
            name="description"
            rows={3}
            maxLength={WORKSPACE_DESCRIPTION_MAX}
            disabled={!details}
            defaultValue={workspace.description}
          />
        </label>
        <label>
          Who can join
          <select
            name="joinMode"
            disabled={!permissions}
            aria-describedby={permissions ? undefined : help}
            defaultValue={workspace.joinMode}
          >
            {(Object.keys(joinModes) as JoinMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {joinModes[mode]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Who can create channels
          <select
            name="channelCreation"
            disabled={!permissions}
            aria-describedby={permissions ? undefined : help}
            defaultValue={workspace.channelCreation}
          >
            {(Object.keys(creators) as PermissionLevel[]).map((level) => (
              <option key={level} value={level}>
                {creators[level]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Who can archive channels
          <select
            name="channelArchiving"
            disabled={!permissions}
            aria-describedby={permissions ? undefined : help}
            defaultValue={workspace.channelArchiving}
          >
            {(Object.keys(archivers) as PermissionLevel[]).map((level) => (
              <option key={level} value={level}>
                {archivers[level]}
              </option>
            ))}
          </select>
        </label>
        {!permissions && (
          <p className="muted" id={help}>
            Only owners change who can join, create and archive channels.
          </p>
        )}
        {actor.serverAdmin && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              name="defaultForNewAccounts"
              defaultChecked={workspace.defaultForNewAccounts}
            />
            New accounts join this workspace automatically
          </label>
        )}
        <div className="form-actions">
          <button className="primary" disabled={busy || !details}>
            Save settings
          </button>
        </div>
      </form>
      {canDeleteWorkspace(actor) && (
        <section className="danger-zone" aria-labelledby={`${help}-danger`}>
          <h3 id={`${help}-danger`}>Danger zone</h3>
          <p className="muted">
            Deleting the workspace removes its channels, messages and files for
            good.
          </p>
          <button
            className="secondary danger"
            disabled={busy}
            onClick={() => {
              setFeedback({ error: "", notice: "" });
              setDeleting(true);
            }}
          >
            Delete workspace
          </button>
        </section>
      )}
    </>
  );
}
