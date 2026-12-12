import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ChangeResult,
  CloudflareRpcContract,
  ConnectionRow,
  ConnectionsView,
  LoginStartResult,
} from "./rpc.js";
import { Button } from "./components/ui/button";
import { Checkbox } from "./components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { SettingsBadge, SettingsSection } from "./components/ui/settings-section";
import { cn } from "./lib/utils";

/**
 * Settings → Cloudflare: the stored login and API token as rows, an "Add account" menu and the sign-in and
 * token dialogs. Every action is an RPC into the same connection ops `bb think login | logout | connect |
 * disconnect` run. The token and the pasted address travel to the server once and never come back; this page
 * never sees a credential, the PKCE verifier or the state.
 */

const CONNECTION_CHANNEL = "connection";
const TOKEN_DASHBOARD_URL = "https://dash.cloudflare.com/profile/api-tokens";
const MEMORY_SCOPE = "agent-memory.write";
const REDIRECT_HOST = "127.0.0.1";
const EXPIRY_WARNING_MS = 3 * 24 * 3_600_000;
const ALWAYS_GRANTED = new Set(["offline_access", "user:read", "account:read"]);

type Method = ConnectionRow["method"];
type Failure = Extract<ChangeResult, { ok: false }>["error"];
type StartedLogin = Extract<LoginStartResult, { ok: true }>;
type DialogState =
  | { kind: "login"; again: boolean; memory: boolean }
  | { kind: "token" }
  | { kind: "remove"; row: ConnectionRow }
  | null;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function relative(timestamp: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

function until(timestamp: number, now: number): string {
  const minutes = Math.max(0, Math.round((timestamp - now) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const methodLabel = (method: Method) => (method === "login" ? "Login" : "API token");

function rowName(row: ConnectionRow): string {
  return row.accountName ?? row.accountId ?? "No account selected";
}

type Status = { label: string; dot: string };

/** The status a row shows: the last live check, the login's 30-day expiry, then the token's. */
export function statusOf(row: ConnectionRow, now: number): Status {
  const check = row.check;
  const bad = "bg-destructive";
  if (row.method === "login" && (check?.state === "needs_sign_in" || (row.expiresAt !== null && row.expiresAt <= now))) {
    return { label: "Needs sign-in again", dot: bad };
  }
  if (check?.state === "expired") return { label: "Token expired", dot: bad };
  if (check?.state === "disabled") return { label: "Token disabled", dot: bad };
  if (check?.state === "rejected") return { label: "Token rejected", dot: bad };
  if (check === null || check.state === "unchecked") return { label: "Unchecked", dot: "bg-muted-foreground/50" };
  if (check.missing.length > 0) {
    const more = check.missing.length > 1 ? ` (+${check.missing.length - 1} more)` : "";
    return { label: `Missing permission ${check.missing[0]}${more}`, dot: "bg-warning" };
  }
  if (row.expiresAt !== null && row.expiresAt - now < EXPIRY_WARNING_MS) {
    return { label: `Expires in ${until(row.expiresAt, now)}`, dot: "bg-warning" };
  }
  return { label: "Active", dot: "bg-success" };
}

/** `workers-observability.read` → `observability`; the three always-granted scopes are left out. */
function compactScopes(scopes: readonly string[]): string {
  return scopes
    .filter((scope) => !ALWAYS_GRANTED.has(scope))
    .map((scope) => scope.replace(/^workers-/, "").replace(/\.(read|write)$/, (_m, access: string) => (access === "write" ? " (write)" : "")))
    .join(", ");
}

const FAILURE_TEXT: Record<string, string> = {
  state_mismatch: "That address belongs to an older sign-in attempt. Paste the address from the newest link shown here, or start over.",
  login_expired: "This sign-in expired (links last 10 minutes). Start over to get a new link.",
  no_pending_login: "No sign-in is waiting for an address. Start over to get a new link.",
  invalid_grant: "Cloudflare refused the code: it was already used, it expired, or it came from another attempt. Start over and paste the newest address.",
  access_denied: "The sign-in was cancelled on Cloudflare's page. Start over to try again.",
  refused: "Cloudflare refused the sign-in. Start over to try again.",
  invalid_client: "Cloudflare no longer recognises this bb server's sign-in client. Start over; a new one is registered.",
};

function FailureMessage({ failure }: { failure: Failure }) {
  const friendly = FAILURE_TEXT[failure.reason];
  return (
    <div role="alert" className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm">
      <p className="text-destructive-text">{friendly ?? failure.message}</p>
      {friendly ? <p className="text-xs text-muted-foreground">{failure.message}</p> : null}
      {/* Login hints name CLI commands; the friendly text already says what to do here. */}
      {failure.hint && !friendly ? <p className="text-xs text-muted-foreground">{failure.hint}</p> : null}
    </div>
  );
}

function DialogFrame({ title, children, footer, className }: { title: string; children: ReactNode; footer: ReactNode; className?: string }) {
  return (
    <DialogContent hideCloseButton className={cn("max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto]", className)}>
      <DialogHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose aria-label="Close" className="-mr-1 shrink-0 cursor-pointer rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2">
          <Icon name="X" className="size-4" />
          <span className="sr-only">Close</span>
        </DialogClose>
      </DialogHeader>
      <div className="min-h-0 space-y-4 overflow-y-auto">{children}</div>
      <DialogFooter className="flex-row items-center gap-2 sm:space-x-0">{footer}</DialogFooter>
    </DialogContent>
  );
}

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  return (
    <div className="flex gap-1.5" aria-label={`Step ${step} of 3`}>
      {[1, 2, 3].map((value) => (
        <span key={value} className={cn("h-1 flex-1 rounded-full", value <= step ? "bg-primary" : "bg-muted")} />
      ))}
    </div>
  );
}

function AuthorizationUrlRow({ url, openUrl }: { url: string; openUrl: (url: string) => boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const copyLink = useCallback(() => {
    void experimental_copyToClipboard({ text: url }).then(
      (ok) => {
        if (!ok) inputRef.current?.select();
        setCopy(ok ? "copied" : "manual");
      },
      () => {
        inputRef.current?.select();
        setCopy("manual");
      },
    );
  }, [url]);
  return (
    <div>
      <div className="flex gap-2">
        <Input ref={inputRef} readOnly value={url} aria-label="Cloudflare sign-in link" onFocus={(event) => event.currentTarget.select()} />
        <Button variant="outline" className="shrink-0" aria-label="Copy sign-in link" onClick={copyLink}>
          {copy === "copied" ? "Copied" : "Copy"}
        </Button>
        <Button variant="outline" className="shrink-0" onClick={() => openUrl(url)}>
          Open
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copy === "copied" ? "Sign-in link copied" : copy === "manual" ? "Copying was blocked. The link is selected; copy it manually." : ""}
      </span>
    </div>
  );
}

const STALE_REASONS = new Set(["login_expired", "no_pending_login", "invalid_grant", "access_denied", "refused", "invalid_client"]);

function LoginDialog({
  again,
  initialMemory,
  waiting,
  onClose,
}: {
  again: boolean;
  initialMemory: boolean;
  /** The attempt the server holds now (from the page's view), to notice one started in another tab or the terminal. */
  waiting: ConnectionsView["pendingLogin"] | undefined;
  onClose: () => void;
}) {
  const rpc = useRpc<CloudflareRpcContract>();
  const { openUrl } = useBbNavigate();
  const now = useNow(1_000);
  const [memory, setMemory] = useState(initialMemory);
  const [started, setStarted] = useState<StartedLogin | null>(null);
  const [opened, setOpened] = useState(true);
  const [pasted, setPasted] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [done, setDone] = useState<{ view: ConnectionsView; notes: string[] } | null>(null);
  /** The server no longer holds this dialog's attempt (consumed by a failed exchange, or replaced). */
  const [attemptGone, setAttemptGone] = useState(false);
  const remoteHost = typeof window === "undefined" ? null : window.location.hostname;
  const onRemote = remoteHost !== null && remoteHost !== "" && remoteHost !== "localhost" && remoteHost !== REDIRECT_HOST && remoteHost !== "::1";

  async function start() {
    setPending(true);
    setFailure(null);
    try {
      const result = await rpc.call("login.start", { memory });
      if (!result.ok) {
        setFailure(result.error);
        return;
      }
      setStarted(result);
      setAttemptGone(false);
      setPasted("");
      setOpened(openUrl(result.authorizeUrl));
    } catch (error) {
      setFailure({ reason: "error", message: errorText(error), hint: null });
    } finally {
      setPending(false);
    }
  }

  async function finish() {
    const value = pasted.trim();
    if (!value || pending || !started || expired || stale) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await rpc.call("login.finish", { pasted: value });
      setPasted("");
      if (result.ok) {
        setDone({ view: result.view, notes: result.notes });
      } else {
        setFailure(result.error);
        setAttemptGone(result.pendingExpiresAt !== started.expiresAt);
      }
    } catch (error) {
      setFailure({ reason: "error", message: errorText(error), hint: null });
    } finally {
      setPending(false);
    }
  }

  function restart() {
    setStarted(null);
    setFailure(null);
    setAttemptGone(false);
    setPasted("");
  }

  const expired = started !== null && started.expiresAt <= now;
  const remaining = started === null ? 0 : Math.max(0, Math.floor((started.expiresAt - now) / 1_000));
  const login = done?.view.rows.find((row) => row.method === "login") ?? null;
  const step: 1 | 2 | 3 = done ? 3 : started ? 2 : 1;
  // A newer attempt (another tab, or `bb think login`) replaced this one: its link and code no longer work.
  const replaced = started !== null && done === null && waiting != null && waiting.expiresAt > started.expiresAt;
  const stale = replaced || attemptGone || (failure !== null && STALE_REASONS.has(failure.reason));

  return (
    <DialogFrame
      title={again ? "Sign in to Cloudflare again" : "Sign in with Cloudflare"}
      className="sm:max-w-xl"
      footer={
        done ? (
          <>
            <span className="flex-1" />
            <Button onClick={onClose}>Done</Button>
          </>
        ) : started && !expired && !stale ? (
          <>
            <Button variant="ghost" disabled={pending} onClick={restart}>
              Start over
            </Button>
            <span className="flex-1" />
            <Button disabled={pending || pasted.trim() === ""} onClick={() => void finish()}>
              {pending ? "Signing in…" : "Finish sign-in"}
            </Button>
          </>
        ) : started ? (
          <>
            <span className="flex-1" />
            <Button disabled={pending} onClick={restart}>
              Start over
            </Button>
          </>
        ) : (
          <>
            <span className="flex-1" />
            <Button disabled={pending} onClick={() => void start()}>
              {pending ? "Starting…" : "Continue to Cloudflare"}
            </Button>
          </>
        )
      }
    >
      <StepIndicator step={step} />
      {done ? (
        <div className="space-y-2">
          <h3 className="text-base font-semibold">Signed in{login?.accountName ? `: ${login.accountName}` : ""}</h3>
          <p className="text-sm text-muted-foreground">
            The login is stored as a secret on this bb server and refreshed automatically. It lasts 30 days.
          </p>
          {done.notes.map((note) => (
            <p key={note} className="text-xs text-muted-foreground">
              {note}
            </p>
          ))}
        </div>
      ) : started === null ? (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Cloudflare opens. Sign in and approve read access.</li>
            <li>
              Your browser then lands on a {REDIRECT_HOST} page that does not load. That is expected: copy the whole
              address from the address bar.
            </li>
            <li>Paste it here.</li>
          </ol>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={memory} onCheckedChange={(value) => setMemory(value === true)} aria-label="Also allow Agent Memory" className="mt-0.5" />
            <span>
              <span className="block">Also allow Agent Memory</span>
              <span className="block text-xs text-muted-foreground">
                Adds {MEMORY_SCOPE}, which every Agent Memory command needs. Cloudflare then preselects nothing: tick
                the permissions yourself.
              </span>
            </span>
          </label>
          {failure ? <FailureMessage failure={failure} /> : null}
        </>
      ) : (
        <>
          {!opened ? (
            <p role="status" className="text-sm text-muted-foreground">
              Your browser did not open the link. Copy it or use Open.
            </p>
          ) : null}
          <AuthorizationUrlRow url={started.authorizeUrl} openUrl={openUrl} />
          <div role="note" className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
            After you approve, Cloudflare sends your browser to {started.redirectUri}.{" "}
            {onRemote
              ? `This bb runs on ${remoteHost}, so nothing answers there and the page will not load. `
              : "Nothing answers there, so the page will not load. "}
            Copy the whole address from the address bar and paste it below.
          </div>
          {started.replacesLogin ? (
            <p className="text-xs text-muted-foreground">Finishing replaces the login stored now.</p>
          ) : null}
          <Input
            aria-label="Address Cloudflare sent you to"
            placeholder={`http://${REDIRECT_HOST}:8976/cloudflare-think/callback?code=…&state=…`}
            value={pasted}
            disabled={pending || expired || stale}
            onChange={(event) => setPasted(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void finish();
            }}
          />
          {replaced ? (
            <p role="alert" className="text-sm text-destructive-text">
              A newer sign-in was started in another tab or the terminal, so this link no longer works. Start over, or
              finish the sign-in where it was started.
            </p>
          ) : null}
          {failure ? <FailureMessage failure={failure} /> : null}
          {failure && attemptGone && !STALE_REASONS.has(failure.reason) && !replaced ? (
            <p className="text-xs text-muted-foreground">This sign-in attempt can no longer be finished. Start over to get a new link.</p>
          ) : null}
          <p className="text-center text-xs text-muted-foreground" aria-live="polite">
            {expired
              ? "This link expired. Start over to get a new one."
              : stale
                ? ""
                : `Link expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`}
          </p>
        </>
      )}
    </DialogFrame>
  );
}

function TokenDialog({ onClose }: { onClose: () => void }) {
  const rpc = useRpc<CloudflareRpcContract>();
  const { openUrl } = useBbNavigate();
  const [token, setToken] = useState("");
  const [accountId, setAccountId] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [done, setDone] = useState<{ view: ConnectionsView; notes: string[] } | null>(null);
  const account = accountId.trim();
  const accountInvalid = account !== "" && !/^[0-9a-fA-F]{32}$/.test(account);

  async function submit() {
    if (token.trim() === "" || accountInvalid) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await rpc.call("token.connect", { token: token.trim(), accountId: account === "" ? null : account });
      if (result.ok) {
        setToken("");
        setDone({ view: result.view, notes: result.notes });
      } else {
        setFailure(result.error);
      }
    } catch (error) {
      setFailure({ reason: "error", message: errorText(error), hint: null });
    } finally {
      setPending(false);
    }
  }

  const row = done?.view.rows.find((item) => item.method === "token") ?? null;
  return (
    <DialogFrame
      title="Use an API token"
      footer={
        done ? (
          <>
            <span className="flex-1" />
            <Button onClick={onClose}>Done</Button>
          </>
        ) : (
          <>
            <span className="flex-1" />
            <Button disabled={pending || token.trim() === "" || accountInvalid} onClick={() => void submit()}>
              {pending ? "Checking…" : "Connect"}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="space-y-2">
          <h3 className="text-base font-semibold">Connected{row?.accountName ? `: ${row.accountName}` : ""}</h3>
          <p className="text-sm text-muted-foreground">The token is stored as a secret on this bb server and is never shown again.</p>
          {done.notes.map((note) => (
            <p key={note} className="text-xs text-muted-foreground">
              {note}
            </p>
          ))}
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            For CI or a scoped token. Create a read-only, account-scoped token in the{" "}
            <button type="button" className="underline underline-offset-2" onClick={() => openUrl(TOKEN_DASHBOARD_URL)}>
              Cloudflare dashboard
            </button>
            . It is checked with Cloudflare before it is stored.
          </p>
          <Input
            type="password"
            aria-label="API token"
            placeholder="API token"
            value={token}
            disabled={pending}
            onChange={(event) => setToken(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !pending) void submit();
            }}
          />
          <div className="space-y-1">
            <Input
              aria-label="Account id (optional)"
              placeholder="Account id (optional, 32 hex characters)"
              value={accountId}
              disabled={pending}
              aria-invalid={accountInvalid}
              onChange={(event) => setAccountId(event.target.value)}
            />
            <p className={cn("text-xs", accountInvalid ? "text-destructive-text" : "text-muted-foreground")}>
              {accountInvalid ? "An account id is 32 hex characters." : "Needed when the token sees several accounts, and for account tokens."}
            </p>
          </div>
          {failure ? <FailureMessage failure={failure} /> : null}
        </>
      )}
    </DialogFrame>
  );
}

function RemoveDialog({ row, onClose, onRemove }: { row: ConnectionRow; onClose: () => void; onRemove: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const login = row.method === "login";
  return (
    <DialogFrame
      title={login ? "Remove the Cloudflare login?" : "Remove the API token?"}
      footer={
        <>
          <span className="flex-1" />
          <Button variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => {
              setPending(true);
              setError(null);
              onRemove().then(onClose, (reason: unknown) => {
                setError(errorText(reason));
                setPending(false);
              });
            }}
          >
            Remove
          </Button>
        </>
      }
    >
      <p className="text-sm text-muted-foreground">
        {login
          ? "The login is revoked at Cloudflare and deleted from this bb server."
          : `The token is deleted from this bb server. It stays valid at Cloudflare until you revoke it in the dashboard (${TOKEN_DASHBOARD_URL}).`}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive-text">
          {error}
        </p>
      ) : null}
    </DialogFrame>
  );
}

type RowAction = "prefer" | "check" | "again" | "remove";

function ConnectionRowView({
  row,
  both,
  checking,
  now,
  onAction,
}: {
  row: ConnectionRow;
  both: boolean;
  checking: boolean;
  now: number;
  onAction: (action: RowAction) => void;
}) {
  const status = statusOf(row, now);
  const name = rowName(row);
  const label = `${name} (${methodLabel(row.method)})`;
  const scopes = row.scopes ? compactScopes(row.scopes) : null;
  const readable = row.method === "token" && row.check ? row.check.readable : null;
  return (
    <div className="group flex items-center gap-2 py-2.5 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-foreground">{name}</span>
          {row.accountName && row.accountId ? (
            <span className="hidden truncate font-mono text-2xs text-subtle-foreground/75 sm:inline">{row.accountId}</span>
          ) : null}
          <SettingsBadge>{methodLabel(row.method)}</SettingsBadge>
          {row.preferred ? <SettingsBadge>Preferred</SettingsBadge> : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-subtle-foreground/75">
          <span className="inline-flex shrink-0 items-center gap-1.5" data-testid={`status-${row.method}`}>
            <span className={cn("size-1.5 rounded-full", status.dot)} />
            {status.label}
          </span>
          {scopes ? <span title={row.scopes?.join(" ")}>{scopes}</span> : null}
          {readable && readable.length > 0 ? <span>reads {readable.join(", ")}</span> : null}
          {both && !row.inUse ? <span>not used by remote commands</span> : null}
          {checking ? <span>checking…</span> : row.check ? <span>checked {relative(row.check.checkedAt, now)}</span> : null}
        </div>
        {row.accountId === null ? (
          <p className="text-xs text-warning-text">
            No account selected. The login sees several accounts: run <code>bb think login --account &lt;id&gt;</code>.
          </p>
        ) : null}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 data-[state=open]:bg-state-active" aria-label={`Actions: ${label}`}>
            <Icon name="MoreHorizontal" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem disabled={row.inUse} onSelect={() => onAction("prefer")}>
            <Icon name="CircleCheck" />
            Use for remote commands
          </DropdownMenuItem>
          <DropdownMenuItem disabled={checking} onSelect={() => onAction("check")}>
            <Icon name="RotateCcw" />
            Check now
          </DropdownMenuItem>
          {row.method === "login" ? (
            <DropdownMenuItem onSelect={() => onAction("again")}>
              <Icon name="UserRound" />
              Sign in again
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => onAction("remove")}>
            <Icon name="Trash2" />
            Remove…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function AddAccountMenu({ onChoose }: { onChoose: (choice: "login" | "token") => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline">
          <Icon name="Plus" className="size-3.5" />
          Add account
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuItem className="items-start py-2" onSelect={() => onChoose("login")}>
          <Icon name="UserRound" className="mt-0.5" />
          <span>
            <span className="block">Sign in with Cloudflare</span>
            <span className="block text-xs text-muted-foreground">Opens Cloudflare; paste the address back here</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem className="items-start py-2" onSelect={() => onChoose("token")}>
          <Icon name="Lock" className="mt-0.5" />
          <span>
            <span className="block">Use an API token</span>
            <span className="block text-xs text-muted-foreground">For CI or scoped tokens</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CloudflareSettings() {
  const rpc = useRpc<CloudflareRpcContract>();
  const now = useNow(30_000);
  const [view, setView] = useState<ConnectionsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [checking, setChecking] = useState<ReadonlySet<Method>>(new Set());
  const autoChecked = useRef(new Set<string>());
  // Realtime refetches, checks and actions overlap: only the newest load applies, and a newer action result
  // (which bumps the counter) wins over a load issued before it.
  const viewSeq = useRef(0);
  const apply = useCallback((next: ConnectionsView) => {
    viewSeq.current += 1;
    setView(next);
  }, []);

  const load = useCallback(() => {
    const seq = ++viewSeq.current;
    rpc.call("connection.get").then(
      (next) => {
        if (seq !== viewSeq.current) return;
        setView(next);
        setLoadError(null);
      },
      (error: unknown) => {
        if (seq === viewSeq.current) setLoadError(errorText(error));
      },
    );
  }, [rpc]);

  useEffect(load, [load]);
  useRealtime(CONNECTION_CHANNEL, load);

  const check = useCallback(
    (method: Method) => {
      setChecking((current) => new Set(current).add(method));
      rpc
        .call("connection.check", { method })
        .then(apply, (error: unknown) => setActionError(`Check failed: ${errorText(error)}`))
        .finally(() =>
          setChecking((current) => {
            const next = new Set(current);
            next.delete(method);
            return next;
          }),
        );
    },
    [rpc, apply],
  );

  // A row nobody checked yet (a fresh install, or a login made in the terminal) is checked once on open.
  useEffect(() => {
    for (const row of view?.rows ?? []) {
      const key = `${row.method}:${row.obtainedAt ?? ""}`;
      if (row.check !== null || autoChecked.current.has(key)) continue;
      autoChecked.current.add(key);
      check(row.method);
    }
  }, [view, check]);

  function act(row: ConnectionRow, action: RowAction) {
    setActionError(null);
    if (action === "check") return check(row.method);
    if (action === "again") return setDialog({ kind: "login", again: true, memory: row.scopes?.includes(MEMORY_SCOPE) ?? false });
    if (action === "remove") return setDialog({ kind: "remove", row });
    rpc.call("connection.prefer", { method: row.method }).then(apply, (error: unknown) => setActionError(errorText(error)));
  }

  async function remove(row: ConnectionRow) {
    if (row.method === "login") {
      const result = await rpc.call("login.remove");
      apply(result.view);
      if (!result.revoked && result.detail) setActionError(`The login was deleted here, but revoking it at Cloudflare failed (${result.detail}). It expires on its own within 30 days.`);
    } else {
      apply(await rpc.call("token.remove"));
    }
  }

  const rows = view?.rows ?? [];
  const both = rows.length > 1;
  const close = () => {
    setDialog(null);
    load();
  };

  return (
    <SettingsSection
      title="Cloudflare"
      description="Read deployed Think agents, agent traces and Agent Memory from your Cloudflare account."
      action={<AddAccountMenu onChoose={(choice) => setDialog(choice === "login" ? { kind: "login", again: false, memory: false } : { kind: "token" })} />}
    >
      {loadError ? (
        <p role="alert" className="py-2.5 text-sm text-destructive-text">
          Could not load the Cloudflare connection: {loadError}
        </p>
      ) : view === null ? (
        <p className="py-2.5 text-sm text-subtle-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="py-3 text-sm">
          <p className="text-foreground">No Cloudflare account connected.</p>
          <p className="mt-0.5 text-xs text-subtle-foreground/75">
            Sign in with Cloudflare, or add an API token for CI. Remote commands (<code>bb think trace --remote</code>,{" "}
            <code>deployed</code>, <code>memory</code>) and the matching agent tools use it.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border">
          {rows.map((row) => (
            <ConnectionRowView key={row.method} row={row} both={both} checking={checking.has(row.method)} now={now} onAction={(action) => act(row, action)} />
          ))}
        </div>
      )}
      {view?.pendingLogin && dialog === null ? (
        <p role="status" className="border-t border-border py-2 text-xs text-subtle-foreground/75">
          A sign-in is waiting for its address (expires in {until(view.pendingLogin.expiresAt, now)}). Starting a new one
          here replaces it.
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="border-t border-border py-2 text-xs text-destructive-text">
          {actionError}
        </p>
      ) : null}
      <Dialog open={dialog !== null} onOpenChange={(open) => (open ? undefined : close())}>
        {dialog?.kind === "login" ? <LoginDialog again={dialog.again} initialMemory={dialog.memory} waiting={view?.pendingLogin} onClose={close} /> : null}
        {dialog?.kind === "token" ? <TokenDialog onClose={close} /> : null}
        {dialog?.kind === "remove" ? <RemoveDialog row={dialog.row} onClose={close} onRemove={() => remove(dialog.row)} /> : null}
      </Dialog>
    </SettingsSection>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "cloudflare", component: CloudflareSettings });
});
