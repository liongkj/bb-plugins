import {
  useCallback,
  useEffect,
  useState,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  useRpc,
  type ExperimentalSidebarFooterDisclosureProps,
} from "@get-bb/plugin-sdk/app";
import type { accountPoolRpcContract } from "./src/rpc.js";
import { pace, windows, ringWindow } from "./src/sidebar-usage.js";
import type { PoolStatus, AccountSummary } from "./src/contracts.js";
const COLOR_KEY = "account-pool:sidebar-color";
const DEFAULT_COLOR = "#2680e8";

const temporaryColors = new Map<string, string | null>();

function readColor(key: string) {
  if (temporaryColors.has(key)) return temporaryColors.get(key) ?? null;
  try {
    const value = window.localStorage.getItem(key);
    return value && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
  } catch {
    return null;
  }
}

function subscribe(notify: () => void) {
  window.addEventListener(COLOR_KEY, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(COLOR_KEY, notify);
    window.removeEventListener("storage", notify);
  };
}

function useColor(id?: string) {
  const key = id ? COLOR_KEY + ":" + id : COLOR_KEY;
  const custom = useSyncExternalStore(subscribe, () => readColor(key));
  const fallback = useSyncExternalStore(subscribe, () => readColor(COLOR_KEY));
  function changeColor(value: string | null) {
    if (value !== null && !/^#[0-9a-f]{6}$/i.test(value)) return;
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
      temporaryColors.delete(key);
    } catch {
      temporaryColors.set(key, value);
    }
    window.dispatchEvent(new Event(COLOR_KEY));
  }
  return { color: custom ?? fallback ?? DEFAULT_COLOR, custom, changeColor };
}

function ColorPicker({ account }: { account?: Account }) {
  const suffix = account ? " for " + account.name : "";
  const { color, custom, changeColor } = useColor(account?.id);
  return (
    <>
      {custom !== null && (account || color !== DEFAULT_COLOR) && (
        <button
          className="text-muted-foreground hover:text-sidebar-foreground"
          onClick={() => changeColor(null)}
          aria-label={"Reset usage color" + suffix}
          style={account ? { order: 1, fontSize: 15 } : undefined}
          title="Restore default color"
        >
          {account ? "↺" : "Reset"}
        </button>
      )}
      <label
        className="focus-within:ring-2"
        title={"Change usage color" + suffix}
        style={{
          position: "relative",
          flexShrink: 0,
          width: account ? 14 : 18,
          height: account ? 14 : 18,
          borderRadius: "50%",
          background: color,
          border: "1px solid #8886",
        }}
      >
        <input
          type="color"
          aria-label={"Usage color" + suffix}
          value={color}
          onChange={(event) => changeColor(event.currentTarget.value)}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            opacity: 0,
            cursor: "pointer",
          }}
        />
      </label>
    </>
  );
}

function sidebarAccounts(pool: PoolStatus) {
  return pool.accounts
    .filter((a) => a.enabled)
    .map((a) => ({
      id: a.id,
      name: a.label || a.email || a.provider,
      provider: a.provider,
      state: a.status,
      active: pool.activeAccounts[a.provider] === a.id,
      busy: a.inFlight > 0,
      windows: windows(a),
    }));
}
type Account = ReturnType<typeof sidebarAccounts>[number];

function Meter({
  color,
  window: w,
  now,
}: {
  color: string;
  window: Account["windows"][number];
  now: number;
}) {
  const weekly = w.minutes === 10080;
  const title = weekly ? "This week" : "Current session";
  const mark = pace(w.minutes, w.reset, now);
  const expired = w.reset !== null && w.reset <= now;
  const reset =
    w.reset === null
      ? "Reset unknown"
      : expired
        ? "Awaiting reset data"
        : "Resets " +
          new Date(w.reset).toLocaleTimeString(undefined, {
            weekday: weekly ? "short" : undefined,
            hour: "numeric",
            minute: "2-digit",
          });
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(95px, 36%) 1fr 34px",
        alignItems: "center",
        gap: "3px 9px",
        marginTop: 10,
        fontSize: 12,
      }}
    >
      <span>{title}</span>
      <div
        role="meter"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.max(0, w.used))}
        style={{
          height: 7,
          position: "relative",
          background: color + "2b",
          borderRadius: 9,
        }}
      >
        <div
          style={{
            width: Math.min(100, Math.max(0, w.used)) + "%",
            height: "100%",
            borderRadius: 9,
            background: color,
          }}
        />
        <span
          style={{
            position: "absolute",
            left: "50%",
            top: 0,
            bottom: 0,
            borderLeft: "1px solid #ffffffaa",
          }}
        />
        {mark && (
          <span
            title={"Time elapsed · " + mark.text}
            style={{
              position: "absolute",
              top: -4,
              left: mark.percent + "%",
              transform: "translateX(-50%)",
              width: 2,
              height: 15,
              borderRadius: 2,
              background: "currentColor",
              boxShadow: "0 0 0 1px var(--sidebar, white)",
            }}
          />
        )}
      </div>
      <span style={{ textAlign: "right" }}>{w.used}%</span>
      <span className="text-muted-foreground" style={{ fontSize: 11 }}>
        {reset}
      </span>
      <span
        className="text-muted-foreground"
        style={{ fontSize: 11, gridColumn: "2/4" }}
      >
        {mark ? "Now: " + mark.text : ""}
      </span>
    </div>
  );
}
export function PoolSidebar({
  dismiss,
}: ExperimentalSidebarFooterDisclosureProps) {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [accounts, setAccounts] = useState<Account[]>();
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const pending = useRef(false);
  const refresh = useCallback(async () => {
    if (pending.current || document.hidden) return;
    pending.current = true;
    try {
      setAccounts(sidebarAccounts(await rpc.call("status.get", null)));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setNow(Date.now());
      pending.current = false;
    }
  }, [rpc]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);
  return (
    <div
      style={{
        fontVariantNumeric: "tabular-nums",
        fontSize: 12,
        lineHeight: 1.3,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "6px 10px",
        }}
      >
        <strong style={{ flex: 1 }}>OXI Pool</strong>
        <ColorPicker />
        <button
          aria-label="Refresh OXI Pool"
          title="Refresh pool status"
          className="hover:bg-sidebar-accent rounded-md"
          style={{ width: 26, height: 24, fontSize: 17 }}
          onClick={refresh}
        >
          ↻
        </button>
        <button
          aria-label="Collapse OXI Pool"
          className="hover:bg-sidebar-accent rounded-md"
          style={{ width: 26, height: 24, fontSize: 16 }}
          onClick={dismiss}
        >
          ⌄
        </button>
      </header>
      <div style={{ maxHeight: "42vh", overflowY: "auto" }}>
        {failed ? (
          <p role="status" style={{ padding: 10 }}>
            OXI Pool unavailable.{" "}
            {accounts ? "Showing the last reading." : "Check Account Pooler."}
          </p>
        ) : !accounts ? (
          <p style={{ padding: 10 }}>Loading quotas…</p>
        ) : !accounts.length ? (
          <p style={{ padding: 10 }}>No enabled accounts</p>
        ) : null}
        {accounts?.map((a) => (
          <AccountRow key={a.id} a={a} now={now} />
        ))}
      </div>
    </div>
  );
}

function AccountRow({ a, now }: { a: Account; now: number }) {
  const { color } = useColor(a.id);
  return (
    <section
      className="border-t border-sidebar-border"
      style={{ padding: "10px 12px 12px" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
        <ColorPicker account={a} />
        <strong className="truncate" title={a.name}>
          {a.name}
        </strong>
        <span
          className="text-muted-foreground"
          style={{ textTransform: "capitalize", fontSize: 11 }}
        >
          {a.provider}
        </span>
        {(a.state !== "ready" || a.active || a.busy) && (
          <span
            style={{
              marginLeft: "auto",
              fontSize: 11,
              borderRadius: 12,
              padding: "2px 8px",
              background: color + "21",
              whiteSpace: "nowrap",
            }}
          >
            {a.state !== "ready" ? a.state : a.busy ? "In use" : "Active"}
          </span>
        )}
      </div>
      {a.windows.length ? (
        a.windows.map((w) => (
          <Meter color={color} key={w.minutes} window={w} now={now} />
        ))
      ) : (
        <p className="text-muted-foreground">
          No session or weekly quota reported
        </p>
      )}
    </section>
  );
}

// BB accepts only a static icon here. Keep the native button and keyboard controls.
const trigger =
  'button:is([data-testid="plugin-sidebar-footer-item-account-pool-balanced-usage"],[aria-label="OXI Pool"])[aria-expanded="false"]';

export function QuotaRing({ account }: { account: AccountSummary | null }) {
  const { color } = useColor(account?.id);
  const quota = account?.enabled ? ringWindow(account, Date.now()) : undefined;
  if (!quota) return null;
  const percent = Math.max(0, Math.min(100, quota.used));
  return (
    <style>{`
    ${trigger} { position: relative; }
    ${trigger} > svg, ${trigger} > img { opacity: 0 !important; }
    ${trigger}::before, ${trigger}::after {
      content: ""; position: absolute; pointer-events: none;
      top: 50%; left: 50%; transform: translate(-50%, -50%);
    }
    ${trigger}::before {
      width: 20px; height: 20px; border-radius: 50%;
      background-image: conic-gradient(${color} ${percent}%, rgba(142,142,150,.28) 0);
      mask: radial-gradient(closest-side,transparent 77%,black 83%);
    }
    ${trigger}::after {
      width: 7px; height: 7px; border-radius: 1.5px;
      background: ${color}; opacity: .8;
      transform: translate(-50%, -50%) rotate(45deg);
    }
  `}</style>
  );
}
