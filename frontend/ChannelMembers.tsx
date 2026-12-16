import { useState, type FormEvent } from "react";
import { Ellipsis, LogOut, Search, UserPlus } from "lucide-react";
import { roleLabel } from "../shared/permissions";
import type { Conversation, User, Workspace } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { confirmLeave } from "./ChannelSettings";
import { PeoplePicker } from "./CreateConversation";
import type { People } from "./Navigation";
import { findPeople } from "./search";
import { Avatar, ErrorNotice, Modal } from "./ui";
import {
  abilitiesFor,
  workspaceActor,
  workspaceMembers,
  workspaceRole,
} from "./workspaces";
import "./admin.css";

// Who is in a conversation. In channels, the people who may also add and
// remove members and choose channel managers (channelAbilities).
export default function MembersDialog({
  conversation: c,
  people,
  users,
  self,
  online,
  workspace,
  addPeople = false,
  onClose,
  onChanged,
  onGone,
}: {
  conversation: Conversation;
  people: People;
  // The directory, for adding people from the workspace.
  users: User[];
  self: User;
  online: ReadonlySet<string>;
  workspace?: Workspace;
  // Open with the Add people form.
  addPeople?: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
  // Left a private channel: there's nothing to show.
  onGone: () => void;
}) {
  const channel = c.kind === "channel";
  const actor = workspaceActor(self, workspace);
  const can = abilitiesFor(actor, c, workspace);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(addPeople && can.addMembers);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const role = (id: string) => workspaceRole(people.get(id), c.workspaceId);
  // Only owners and admins give guests access to more channels.
  const candidates = workspaceMembers(users, c.workspaceId).filter(
    (person) =>
      !c.memberIds.includes(person.id) &&
      (can.addGuests || role(person.id) !== "guest"),
  );
  const members = c.memberIds
    .map((id) => ({
      id,
      name: people.get(id)?.name || "Former member",
      email: people.get(id)?.email ?? "",
      portrait: people.get(id)?.portrait,
    }))
    .sort((a, b) =>
      a.id === self.id
        ? -1
        : b.id === self.id
          ? 1
          : a.name.localeCompare(b.name),
    );
  const shown = findPeople(members, query);
  async function run(
    path: string,
    init: RequestInit,
    message: string,
    gone = false,
  ) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(path, init);
      if (gone) {
        onGone();
        return;
      }
      await onChanged();
      setNotice(message);
      return true;
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function add(event: FormEvent) {
    event.preventDefault();
    if (!picked.length) return;
    const names = picked.map((id) => people.get(id)?.name).filter(Boolean);
    const done = await run(
      `/conversations/${c.id}/members`,
      json("POST", { userIds: picked }),
      names.length === 1
        ? `${names[0]} added to #${c.name}.`
        : `${picked.length} people added to #${c.name}.`,
    );
    if (done) {
      setAdding(false);
      setPicked([]);
    }
  }
  return (
    <Modal
      title={channel ? "Channel members" : "Conversation members"}
      subtitle={channel ? `#${c.name}` : undefined}
      onClose={onClose}
    >
      <ErrorNotice message={error} />
      {notice && (
        <p className="success-notice" role="status">
          {notice}
        </p>
      )}
      {adding ? (
        <form className="add-members" onSubmit={(event) => void add(event)}>
          <PeoplePicker
            legend="Add people"
            people={candidates}
            selected={picked}
            onChange={setPicked}
            autoFocus
            empty={`Everyone in ${workspace?.name ?? "the workspace"} who can join is already here.`}
          />
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setAdding(false);
                setPicked([]);
              }}
            >
              Cancel
            </button>
            <button className="primary" disabled={busy || !picked.length}>
              Add to channel
            </button>
          </div>
        </form>
      ) : (
        channel && (
          <div className="members-tools">
            <div className="library-search">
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
            {can.addMembers && (
              <button
                className="primary small"
                onClick={() => {
                  setError("");
                  setNotice("");
                  setAdding(true);
                }}
              >
                <UserPlus size={17} /> Add people
              </button>
            )}
          </div>
        )
      )}
      <ul className="member-rows" aria-label="Members">
        {shown.map((member) => {
          const memberRole = role(member.id);
          const manager = c.managerIds.includes(member.id);
          const you = member.id === self.id;
          const menuId = `channel-member-${c.id}-${member.id}`;
          const canManage =
            channel && can.setManagers && memberRole !== "guest";
          const canRemove = channel && can.removeMembers && !you;
          const path = `/conversations/${c.id}/members/${member.id}`;
          return (
            <li className="person-row" key={member.id}>
              <div className="presence-avatar">
                <Avatar
                  name={member.name}
                  portrait={member.portrait}
                  size={30}
                />
                <i
                  role="img"
                  title={online.has(member.id) ? "Online" : "Offline"}
                  aria-label={`${member.name} is ${online.has(member.id) ? "online" : "offline"}`}
                  className={online.has(member.id) ? "online" : ""}
                />
              </div>
              <div className="person-info">
                <strong>
                  {member.name}
                  {you && <small> (you)</small>}
                </strong>
                {member.email && <p>{member.email}</p>}
              </div>
              <div className="member-badges">
                {manager && (
                  <span className="admin-badge admin-role">
                    Channel manager
                  </span>
                )}
                {memberRole && memberRole !== "member" && (
                  <span className="admin-badge">
                    {roleLabel(
                      memberRole,
                      member.id === workspace?.primaryOwnerId,
                    )}
                  </span>
                )}
              </div>
              {(canManage || canRemove) && (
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
                    {canManage && (
                      <button
                        className="text-button"
                        popoverTarget={menuId}
                        popoverTargetAction="hide"
                        onClick={() =>
                          void run(
                            path,
                            json("PATCH", {
                              role: manager ? "member" : "manager",
                            }),
                            manager
                              ? `${member.name} is no longer a channel manager.`
                              : `${member.name} is now a channel manager.`,
                          )
                        }
                      >
                        {manager
                          ? "Remove channel manager"
                          : "Make channel manager"}
                      </button>
                    )}
                    {canRemove && (
                      <button
                        className="text-button danger"
                        popoverTarget={menuId}
                        popoverTargetAction="hide"
                        onClick={() => {
                          if (
                            window.confirm(
                              `Remove ${member.name} from #${c.name}?${c.private ? " They'll need a new invitation to come back." : ""}`,
                            )
                          )
                            void run(
                              path,
                              json("DELETE"),
                              `${member.name} removed from #${c.name}.`,
                            );
                        }}
                      >
                        Remove from channel
                      </button>
                    )}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {query.trim() && !shown.length && (
        <p className="muted member-empty" role="status">
          No members match “{query.trim()}”.
        </p>
      )}
      {can.leave && !adding && (
        <div className="members-footer">
          <button
            className="text-button danger"
            disabled={busy}
            onClick={() => {
              if (confirmLeave(c))
                void run(
                  `/conversations/${c.id}/leave`,
                  json("POST"),
                  `You left #${c.name}.`,
                  c.private,
                );
            }}
          >
            <LogOut size={16} /> Leave channel
          </button>
        </div>
      )}
    </Modal>
  );
}
