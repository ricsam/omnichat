import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Building2,
  Ellipsis,
  KeyRound,
  Plus,
  ShieldCheck,
  UserCheck,
  UserRoundMinus,
  Users,
} from "lucide-react";
import { roleLabel } from "../shared/permissions";
import type { OidcProvider, User, Workspace } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { CreateWorkspaceForm } from "./CreateWorkspace";
import { Avatar, ErrorNotice, Modal, TypedConfirmation } from "./ui";
import "./admin.css";

export type ServerTab = "people" | "workspaces" | "authentication";
type Editor =
  | { kind: "person"; user?: User }
  | { kind: "provider"; provider?: OidcProvider }
  | { kind: "workspace" }
  | { kind: "delete"; workspace: Workspace };
type Action = (
  path: string,
  options: RequestInit,
  message: string,
) => Promise<void>;

const tabs = [
  { id: "people", label: "Accounts", Icon: Users },
  { id: "workspaces", label: "Workspaces", Icon: Building2 },
  { id: "authentication", label: "Authentication", Icon: KeyRound },
] as const;

// Server administrators manage accounts, workspaces and sign-in here.
export default function Admin({
  tab,
  setTab,
  onClose,
  onChanged,
  serverName,
  currentUserId,
  workspaces,
  joinable,
  onOpenWorkspace,
  onJoinWorkspace,
  onCreatedWorkspace,
}: {
  onClose: () => void;
  // Refreshes the directory and the public configuration.
  onChanged: () => Promise<void>;
  serverName: string;
  currentUserId: string;
  // The administrator's workspaces, and the others they can join.
  workspaces: Workspace[];
  joinable: Workspace[];
  onOpenWorkspace: (id: string) => void;
  onJoinWorkspace: (id: string) => Promise<void>;
  onCreatedWorkspace: (workspace: Workspace) => Promise<void>;
  tab: ServerTab;
  setTab: (next: ServerTab) => void;
}) {
  const [users, setUsers] = useState<User[]>([]);
  const [providers, setProviders] = useState<OidcProvider[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [editor, setEditor] = useState<Editor | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const all = [...workspaces, ...joinable].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );

  const load = useCallback(async () => {
    const [people, auth] = await Promise.all([
      api<{ users: User[] }>("/admin/users"),
      api<{ providers: OidcProvider[] }>("/admin/oidc"),
    ]);
    setUsers(people.users);
    setProviders(auth.providers);
  }, []);
  useEffect(() => {
    void load()
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }, [load]);
  // Accounts list their workspaces, which change with the directory.
  const directory = useRef(false);
  useEffect(() => {
    if (!directory.current) {
      directory.current = true;
      return;
    }
    void load().catch(() => {});
  }, [load, workspaces, joinable]);

  useEffect(() => {
    if (!editor && !busy) {
      trigger.current?.focus();
      trigger.current = null;
    }
  }, [editor, busy]);
  useEffect(() => {
    if (error) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  function edit(next: Editor | null, button?: HTMLButtonElement) {
    if (button) trigger.current = button;
    setError("");
    setNotice("");
    setEditor(next);
  }
  function selectTab(next: ServerTab) {
    if (next === tab) return;
    edit(null);
    setTab(next);
  }

  const action: Action = async (path, options, message) => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const result = await api<{ ok?: boolean; message?: string }>(
        path,
        options,
      );
      setEditor(null);
      // A failed discovery check also changes server state: it disables the provider.
      await Promise.all([load(), onChanged()]);
      if (result.ok === false)
        setError(result.message || "Discovery test failed.");
      else setNotice(message);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || busy) return;
    const form = new FormData(event.currentTarget);
    if (editor.kind === "person") {
      const data = {
        name: form.get("name"),
        role: form.get("role"),
        ...(form.get("password") ? { password: form.get("password") } : {}),
      };
      if (editor.user)
        void action(
          `/admin/users/${editor.user.id}`,
          json("PATCH", data),
          "Account saved.",
        );
      else
        void action(
          "/admin/users",
          json("POST", { ...data, email: form.get("email") }),
          "Account saved.",
        );
      return;
    }
    if (editor.kind !== "provider") return;
    const data = {
      label: form.get("label"),
      issuer: form.get("issuer"),
      clientId: form.get("clientId"),
      autoProvision: form.get("autoProvision") === "on",
      ...(form.get("clientSecret")
        ? { clientSecret: form.get("clientSecret") }
        : {}),
    };
    void action(
      editor.provider ? `/admin/oidc/${editor.provider.id}` : "/admin/oidc",
      json(editor.provider ? "PATCH" : "POST", data),
      "Provider saved disabled. Test discovery before enabling sign-in.",
    );
  }

  return (
    <Modal
      title="Server administration"
      subtitle={serverName}
      onClose={onClose}
      wide
    >
      <div className="admin-panel">
        <div className="tabs">
          {tabs.map(({ id, label, Icon }) => (
            <button
              key={id}
              className={tab === id ? "active" : ""}
              aria-pressed={tab === id}
              disabled={busy}
              onClick={() => selectTab(id)}
            >
              <Icon size={17} /> {label}
            </button>
          ))}
        </div>
        <div ref={feedback}>
          {editor?.kind !== "delete" && <ErrorNotice message={error} />}
          {notice && (
            <p className="success-notice" role="status">
              {notice}
            </p>
          )}
        </div>
        {editor?.kind === "workspace" && (
          <>
            <h3 className="admin-form-title">New workspace</h3>
            <CreateWorkspaceForm
              onCancel={() => edit(null)}
              onCreated={onCreatedWorkspace}
            />
          </>
        )}
        {editor?.kind === "delete" && (
          <TypedConfirmation
            title={`Delete ${editor.workspace.name}?`}
            description="This permanently deletes the workspace with all its channels, messages and files. People keep their accounts and their other workspaces."
            expected={editor.workspace.name}
            label="Type the workspace name to confirm"
            action="Delete workspace"
            busy={busy}
            error={error}
            onCancel={() => edit(null)}
            onConfirm={() =>
              void action(
                `/workspaces/${editor.workspace.id}`,
                json("DELETE"),
                `${editor.workspace.name} deleted.`,
              )
            }
          />
        )}
        {(editor?.kind === "person" || editor?.kind === "provider") && (
          <form className="admin-form" onSubmit={save}>
            {editor.kind === "person" ? (
              <PersonFields user={editor.user} />
            ) : (
              <ProviderFields provider={editor.provider} />
            )}
            <div className="form-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => edit(null)}
              >
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                {editor.kind === "person" ? "Save account" : "Save provider"}
              </button>
            </div>
          </form>
        )}
        <div hidden={!!editor}>
          {tab === "people" ? (
            <>
              <div className="admin-top">
                <h3>
                  Accounts <span>{users.length}</span>
                </h3>
                <button
                  className="primary small"
                  disabled={busy}
                  onClick={(event) =>
                    edit({ kind: "person" }, event.currentTarget)
                  }
                >
                  <Plus size={17} /> Add account
                </button>
              </div>
              <ul className="people-list">
                {users.map((user) => (
                  <AccountRow
                    key={user.id}
                    user={user}
                    workspaces={all}
                    self={currentUserId === user.id}
                    busy={busy}
                    onEdit={(button) => edit({ kind: "person", user }, button)}
                    action={action}
                  />
                ))}
              </ul>
            </>
          ) : tab === "workspaces" ? (
            <>
              <div className="admin-top">
                <h3>
                  Workspaces <span>{all.length}</span>
                </h3>
                <button
                  className="primary small"
                  disabled={busy}
                  onClick={(event) =>
                    edit({ kind: "workspace" }, event.currentTarget)
                  }
                >
                  <Plus size={17} /> Create workspace
                </button>
              </div>
              <ul className="people-list">
                {all.map((workspace) => (
                  <WorkspaceRow
                    key={workspace.id}
                    workspace={workspace}
                    currentUserId={currentUserId}
                    busy={busy}
                    action={action}
                    onOpen={() => onOpenWorkspace(workspace.id)}
                    onJoin={async () => {
                      setError("");
                      setNotice("");
                      setBusy(true);
                      try {
                        await onJoinWorkspace(workspace.id);
                        setNotice(`You joined ${workspace.name}.`);
                      } catch (e) {
                        setError(errorMessage(e));
                      } finally {
                        setBusy(false);
                      }
                    }}
                    onDelete={(button) =>
                      edit({ kind: "delete", workspace }, button)
                    }
                  />
                ))}
              </ul>
            </>
          ) : (
            <>
              <div className="admin-top">
                <h3>OpenID Connect</h3>
                <button
                  className="primary small"
                  disabled={busy}
                  onClick={(event) =>
                    edit({ kind: "provider" }, event.currentTarget)
                  }
                >
                  <Plus size={17} /> Add provider
                </button>
              </div>
              <p className="admin-info">
                <ShieldCheck size={20} />
                Local administrator sign-in stays available. Client secrets are
                encrypted and never shown. Existing accounts are not
                automatically linked by email.
              </p>
              {!providers.length && (
                <div className="admin-empty">
                  <KeyRound size={28} />
                  <h3>Bring your own identity</h3>
                  <p className="muted">
                    Connect Keycloak, Authentik, Google Workspace, or another
                    OIDC provider.
                  </p>
                </div>
              )}
              {providers.map((provider) => (
                <ProviderCard
                  key={provider.id}
                  provider={provider}
                  busy={busy}
                  onEdit={(button) =>
                    edit({ kind: "provider", provider }, button)
                  }
                  action={action}
                />
              ))}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function PersonFields({ user }: { user?: User }) {
  return (
    <>
      <h3>{user ? `Edit ${user.name}` : "New account"}</h3>
      <label>
        Full name
        <input
          name="name"
          autoFocus
          required
          maxLength={100}
          defaultValue={user?.name}
        />
      </label>
      <label>
        Email
        <input
          name="email"
          type="email"
          required
          autoComplete="off"
          defaultValue={user?.email}
          disabled={!!user}
        />
      </label>
      <label>
        {user ? "New password (leave blank to keep)" : "Password"}
        <input
          name="password"
          type="password"
          minLength={12}
          maxLength={128}
          required={!user}
          placeholder="At least 12 characters"
          autoComplete="new-password"
        />
      </label>
      <label>
        Server role
        <select name="role" defaultValue={user?.role || "member"}>
          <option value="member">Member</option>
          <option value="admin">Server administrator</option>
        </select>
      </label>
      <p className="muted">
        {user
          ? "Server administrators manage accounts, sign-in and every workspace."
          : "New accounts join the workspaces marked “New accounts join”. Server administrators manage accounts, sign-in and every workspace."}
      </p>
    </>
  );
}

function ProviderFields({ provider }: { provider?: OidcProvider }) {
  return (
    <>
      <h3>{provider ? `Edit ${provider.label}` : "New provider"}</h3>
      <label>
        Display name
        <input
          name="label"
          autoFocus
          required
          defaultValue={provider?.label}
          placeholder="Company SSO"
          maxLength={100}
        />
      </label>
      <label>
        Issuer URL
        <input
          name="issuer"
          type="url"
          required
          defaultValue={provider?.issuer}
          placeholder="https://identity.example.com/realms/team"
        />
      </label>
      <label>
        Client ID
        <input
          name="clientId"
          required
          defaultValue={provider?.clientId}
          autoComplete="off"
        />
      </label>
      <label>
        Client secret{" "}
        {provider?.secretConfigured ? "(leave blank to preserve)" : ""}
        <input
          name="clientSecret"
          type="password"
          autoComplete="new-password"
          required={!provider?.secretConfigured}
        />
      </label>
      <label className="checkbox-label">
        <input
          name="autoProvision"
          type="checkbox"
          defaultChecked={provider?.autoProvision ?? false}
        />
        Allow new accounts from this provider
      </label>
      <p className="muted">
        When enabled, any authenticated identity accepted by this provider can
        join as a member of the workspaces new accounts join. Restrict access at
        your identity provider.
      </p>
      {provider?.enabled && (
        <p className="admin-info">
          Saving changes disables sign-in until you test discovery and enable
          this provider again.
        </p>
      )}
    </>
  );
}

interface RowActions {
  busy: boolean;
  onEdit: (button: HTMLButtonElement) => void;
  action: Action;
}

function AccountRow({
  user,
  workspaces,
  self,
  busy,
  onEdit,
  action,
}: RowActions & { user: User; workspaces: Workspace[]; self: boolean }) {
  const menuId = `account-options-${user.id}`;
  const memberships = workspaces.flatMap((workspace) => {
    const role = user.workspaces?.[workspace.id];
    return role
      ? [
          `${workspace.name} (${roleLabel(role, workspace.primaryOwnerId === user.id)})`,
        ]
      : [];
  });
  function changeAccess() {
    if (busy) return;
    if (
      !user.disabled &&
      !window.confirm(
        `Suspend ${user.name} (${user.email})? This will sign them out of all sessions and prevent them from signing in.`,
      )
    )
      return;
    void action(
      `/admin/users/${user.id}`,
      json("PATCH", { disabled: !user.disabled }),
      user.disabled
        ? "Account reactivated."
        : "Account suspended and sessions revoked.",
    );
  }
  return (
    <li className="person-row">
      <Avatar name={user.name} portrait={user.portrait} size={38} />
      <div className="person-info" id={`person-${user.id}`}>
        <strong>
          {user.name}
          {self && <small> (you)</small>}
        </strong>
        <p>{user.email}</p>
        <p className="person-workspaces">
          {memberships.length ? memberships.join(" · ") : "No workspaces"}
        </p>
      </div>
      {user.disabled ? (
        <span className="admin-badge suspended">Suspended</span>
      ) : user.role === "admin" ? (
        <span className="admin-badge admin-role">
          <ShieldCheck size={14} /> Server admin
        </span>
      ) : (
        <span className="admin-badge">Member</span>
      )}
      <button
        className="text-button"
        aria-describedby={`person-${user.id}`}
        disabled={busy}
        onClick={(event) => onEdit(event.currentTarget)}
      >
        Edit
      </button>
      <button
        className="icon-button"
        popoverTarget={menuId}
        aria-label={`Account options for ${user.name}`}
        disabled={busy}
      >
        <Ellipsis size={19} />
      </button>
      <div className="person-menu" id={menuId} popover="auto">
        <button
          className={user.disabled ? "text-button" : "text-button danger"}
          popoverTarget={menuId}
          popoverTargetAction="hide"
          onClick={changeAccess}
        >
          {user.disabled ? (
            <>
              <UserCheck size={16} /> Reactivate
            </>
          ) : (
            <>
              <UserRoundMinus size={16} /> Suspend
            </>
          )}
        </button>
      </div>
    </li>
  );
}

function WorkspaceRow({
  workspace,
  currentUserId,
  busy,
  action,
  onOpen,
  onJoin,
  onDelete,
}: {
  workspace: Workspace;
  currentUserId: string;
  busy: boolean;
  action: Action;
  onOpen: () => void;
  onJoin: () => Promise<void>;
  onDelete: (button: HTMLButtonElement) => void;
}) {
  const menuId = `workspace-options-${workspace.id}`;
  const members = workspace.memberCount;
  return (
    <li className="person-row">
      <span className="workspace-icon" aria-hidden="true">
        <Building2 size={20} />
      </span>
      <div className="person-info" id={`workspace-${workspace.id}`}>
        <strong>{workspace.name}</strong>
        <p>
          {members} {members === 1 ? "member" : "members"} ·{" "}
          {workspace.joinMode === "open"
            ? "Open to every account"
            : "Invite only"}{" "}
          ·{" "}
          {workspace.role
            ? `Your role: ${roleLabel(workspace.role, workspace.primaryOwnerId === currentUserId)}`
            : "You're not a member"}
        </p>
      </div>
      {workspace.defaultForNewAccounts && (
        <span className="admin-badge enabled">New accounts join</span>
      )}
      {workspace.role ? (
        <button
          className="text-button"
          aria-label={`Open ${workspace.name}`}
          disabled={busy}
          onClick={onOpen}
        >
          Open
        </button>
      ) : (
        <button
          className="text-button"
          aria-label={`Join ${workspace.name}`}
          disabled={busy}
          onClick={() => void onJoin()}
        >
          Join
        </button>
      )}
      <button
        className="icon-button"
        popoverTarget={menuId}
        aria-label={`Workspace options for ${workspace.name}`}
        disabled={busy}
      >
        <Ellipsis size={19} />
      </button>
      <div className="person-menu" id={menuId} popover="auto">
        <button
          className="text-button"
          aria-pressed={workspace.defaultForNewAccounts}
          popoverTarget={menuId}
          popoverTargetAction="hide"
          onClick={() =>
            void action(
              `/workspaces/${workspace.id}`,
              json("PATCH", {
                defaultForNewAccounts: !workspace.defaultForNewAccounts,
              }),
              workspace.defaultForNewAccounts
                ? `New accounts no longer join ${workspace.name}.`
                : `New accounts join ${workspace.name}.`,
            )
          }
        >
          New accounts join this workspace
        </button>
        <button
          className="text-button danger"
          popoverTarget={menuId}
          popoverTargetAction="hide"
          onClick={(event) => onDelete(event.currentTarget)}
        >
          Delete workspace…
        </button>
      </div>
    </li>
  );
}

function ProviderCard({
  provider,
  busy,
  onEdit,
  action,
}: RowActions & { provider: OidcProvider }) {
  const path = `/admin/oidc/${provider.id}`;
  return (
    <article className="provider-card">
      <header>
        <h4>{provider.label}</h4>
        <span className={`admin-badge ${provider.enabled ? "enabled" : ""}`}>
          {provider.enabled ? "Enabled" : "Disabled"}
        </span>
      </header>
      <p className="muted">{provider.issuer}</p>
      <p className="provider-redirect">
        Redirect URI
        <code>
          {window.location.origin}/api/auth/oidc/{provider.id}/callback
        </code>
      </p>
      <p className="muted">
        Secret: {provider.secretConfigured ? "configured" : "missing"} ·
        Discovery:{" "}
        {provider.testSucceeded
          ? "passed"
          : provider.testedAt
            ? "failed"
            : "not verified"}{" "}
        · New accounts: {provider.autoProvision ? "allowed" : "disabled"}
      </p>
      <div className="button-row">
        <button
          className="secondary small"
          disabled={busy}
          onClick={(event) => onEdit(event.currentTarget)}
        >
          Edit
        </button>
        <button
          className="secondary small"
          disabled={busy}
          onClick={() =>
            void action(
              `${path}/test`,
              json("POST"),
              "Discovery passed. This does not verify client credentials; complete a real sign-in after enabling.",
            )
          }
        >
          Test discovery
        </button>
        <button
          className="secondary small"
          disabled={busy || (!provider.enabled && !provider.testSucceeded)}
          onClick={() =>
            void action(
              path,
              json("PATCH", { enabled: !provider.enabled }),
              "Provider updated.",
            )
          }
        >
          {provider.enabled ? "Disable" : "Enable"}
        </button>
        <button
          className="text-button danger"
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                `Remove ${provider.label}? Existing local accounts will remain.`,
              )
            )
              void action(path, json("DELETE"), "Provider removed.");
          }}
        >
          Remove
        </button>
      </div>
    </article>
  );
}
