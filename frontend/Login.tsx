import { useState, type FormEvent } from "react";
import { ArrowRight, Eye, EyeOff, KeyRound, Server } from "lucide-react";
import type { PublicConfig, User } from "../shared/types";
import { api, errorMessage, json } from "./api";
import { Brand, ErrorNotice } from "./ui";
import "./login.css";

export default function Login({
  config,
  onLogin,
}: {
  config: PublicConfig;
  onLogin: (user: User) => void;
}) {
  const [error, setError] = useState(() =>
    new URLSearchParams(location.search).has("error")
      ? "Sign-in could not be completed. Try again or contact your administrator."
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      const result = await api<{ user: User }>(
        "/auth/login",
        json("POST", {
          email: data.get("email"),
          password: data.get("password"),
        }),
      );
      onLogin(result.user);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <aside className="login-story">
        <Brand />
        <p>
          Team chat on
          <br />
          your own terms.
        </p>
      </aside>
      <main className="login-main">
        <section>
          <Brand />
          <h1>Welcome back</h1>
          <p>
            Sign in to <strong>{config.name}</strong>.
          </p>
          <ErrorNotice message={error} />
          {config.providers.length > 0 && (
            <>
              <div className="login-providers">
                {config.providers.map((provider) => (
                  <a
                    className="secondary"
                    key={provider.id}
                    href={`/api/auth/oidc/${provider.id}/start`}
                    onClick={() => {
                      // OIDC returns to /. Remember only the requested same-site
                      // view for this tab; never send it to the identity provider.
                      try {
                        sessionStorage.setItem(
                          "omnichat.signInView",
                          JSON.stringify({
                            path: location.pathname + location.search,
                            time: Date.now(),
                          }),
                        );
                      } catch {
                        /* Storage can be blocked. */
                      }
                    }}
                  >
                    <KeyRound size={20} />
                    <span>Continue with {provider.label}</span>
                  </a>
                ))}
              </div>
              <div className="login-divider">or sign in with email</div>
            </>
          )}
          <form onSubmit={login}>
            <label htmlFor="login-email">Email address</label>
            <input
              id="login-email"
              name="email"
              type="email"
              required
              placeholder="you@company.com"
              autoComplete="username"
            />
            <label htmlFor="login-password">Password</label>
            <div className="login-password">
              <input
                id="login-password"
                name="password"
                type={showPassword ? "text" : "password"}
                required
                placeholder="••••••••••"
                autoComplete="current-password"
                spellCheck={false}
                autoCapitalize="none"
              />
              <button
                className="icon-button"
                type="button"
                aria-label={showPassword ? "Hide password" : "Show password"}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <EyeOff size={19} /> : <Eye size={19} />}
              </button>
            </div>
            <button
              type="submit"
              className="primary login-submit"
              disabled={busy}
            >
              {busy ? "Signing in…" : "Sign in"}
              <ArrowRight size={18} />
            </button>
          </form>
        </section>
        <footer>
          <Server size={15} />
          <span>Self-hosted by {config.name}</span>
        </footer>
      </main>
    </div>
  );
}
