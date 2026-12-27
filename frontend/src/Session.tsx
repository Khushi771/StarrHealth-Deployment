import {
  createContext,
  useContext,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { ShieldCheck } from "lucide-react";
import "./session.css";

type Identity = { user: string | null; role: "local" | "demo" | "officer" | "auditor" };
const SessionContext = createContext<Identity>({ role: "local", user: null });
export function useSession() {
  return useContext(SessionContext);
}

export function Session({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<Identity>();
  const [state, setState] = useState<"checking" | "login" | "offline">(
    "checking",
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function check() {
      try {
        const response = await fetch("/api/session", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 401) {
          setIdentity(undefined);
          setState("login");
          return;
        }
        if (!response.ok) throw Error();
        const current: Identity = await response.json();
        if (controller.signal.aborted) return;
        setIdentity(current);
        if (current.role === "officer" || current.role === "auditor")
          timer = window.setTimeout(check, 30000);
      } catch {
        if (!controller.signal.aborted) {
          setIdentity(undefined);
          setState("offline");
        }
      }
    }
    check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(data)),
      });
      if (response.ok) {
        location.reload();
        return;
      }
      setError(
        response.status === 429
          ? "Too many attempts. Please wait before trying again."
          : "Check your ID and passphrase.",
      );
    } catch {
      setError("Unable to reach the workbench.");
    }
    form.reset();
    setBusy(false);
  }
  if (identity)
    return (
      <SessionContext.Provider key={identity.user ?? "local"} value={identity}>
        {children}
      </SessionContext.Provider>
    );
  return (
    <main className="signIn">
      <ShieldCheck size={36} />
      <h1>Starr Health</h1>
      {state === "checking" ? (
        <p>Checking access…</p>
      ) : state === "offline" ? (
        <button onClick={() => location.reload()}>Reconnect</button>
      ) : (
        <form onSubmit={login}>
          <p>Sign in to the claims workbench</p>
          <label>
            Officer ID
            <input
              name="user"
              autoComplete="username"
              maxLength={64}
              required
            />
          </label>
          <label>
            Passphrase
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={256}
              required
            />
          </label>
          {error && <div role="alert">{error}</div>}
          <button disabled={busy} className="refresh">
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      )}
    </main>
  );
}

export function SignOut() {
  const [failed, setFailed] = useState(false);
  async function logout() {
    try {
      const response = await fetch("/api/session", { method: "DELETE" });
      if (response.ok) {
        location.replace("/");
        location.reload();
        return;
      }
    } catch {
      /* Keep the sign-out control available for a retry. */
    }
    setFailed(true);
  }
  return (
    <button className="signOut" onClick={logout}>
      {failed ? "Retry sign out" : "Sign out"}
    </button>
  );
}
