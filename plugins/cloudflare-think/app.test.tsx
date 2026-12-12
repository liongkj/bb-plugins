// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ConnectionRow, ConnectionsView } from "./rpc.js";

const app = await loadPluginApp(() => import("./app"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ACCOUNT = "023e105f4ecef8ad9ca31a8372d0c353";
const NOW = Date.now();
const AUTHORIZE = "https://mcp.cloudflare.com/authorize?response_type=code&client_id=c&state=s&code_challenge=x&code_challenge_method=S256";
const REDIRECT = "http://127.0.0.1:8976/cloudflare-think/callback";

function check(overrides: Partial<NonNullable<ConnectionRow["check"]>> = {}): NonNullable<ConnectionRow["check"]> {
  return { state: "active", checkedAt: NOW - 5 * 60_000, identity: "dev@example.com", detail: null, missing: [], readable: ["trace", "deployed"], expiresOn: null, ...overrides };
}

function loginRow(overrides: Partial<ConnectionRow> = {}): ConnectionRow {
  return {
    method: "login",
    inUse: true,
    preferred: false,
    accountId: ACCOUNT,
    accountName: "Acme Prod",
    scopes: ["offline_access", "user:read", "account:read", "workers-observability.read", "workers-scripts.read"],
    obtainedAt: NOW - 3_600_000,
    expiresAt: NOW + 29 * 24 * 3_600_000,
    check: check(),
    ...overrides,
  };
}

function tokenRow(overrides: Partial<ConnectionRow> = {}): ConnectionRow {
  return { method: "token", inUse: true, preferred: false, accountId: ACCOUNT, accountName: "Acme Prod", scopes: null, obtainedAt: null, expiresAt: null, check: check({ identity: null }), ...overrides };
}

function view(rows: ConnectionRow[] = [], overrides: Partial<ConnectionsView> = {}): ConnectionsView {
  return { rows, preferred: "login", pendingLogin: null, ...overrides };
}

function render(rows: ConnectionRow[], rpc: Record<string, (input: never) => unknown> = {}, openUrl: (url: string) => boolean = () => true) {
  return renderSlot(app.settingsSections[0]!, {}, {
    rpc: { "connection.get": () => view(rows), ...rpc } as never,
    openUrl,
  });
}

async function openMenu(slot: ReturnType<typeof render>, name: string) {
  fireEvent.pointerDown(await slot.findByRole("button", { name }), { button: 0, ctrlKey: false });
}

describe("Cloudflare settings", () => {
  it("registers one settings section with an empty state and the Add account menu", async () => {
    expect(app.settingsSections).toHaveLength(1);
    const slot = render([]);
    expect(await slot.findByText("No Cloudflare account connected.")).toBeTruthy();
    expect(slot.getByText("Cloudflare")).toBeTruthy();
    expect(slot.getByText("Read deployed Think agents, agent traces and Agent Memory from your Cloudflare account.")).toBeTruthy();
    await openMenu(slot, "Add account");
    expect(await slot.findByRole("menuitem", { name: /Sign in with Cloudflare/ })).toBeTruthy();
    expect(slot.getByRole("menuitem", { name: /Use an API token/ })).toBeTruthy();
  });

  it("shows one row per stored method with badges, status and scopes", async () => {
    const slot = render([
      loginRow({ preferred: true }),
      tokenRow({ inUse: false, check: check({ missing: ["Account › Workers Scripts › Read"], readable: ["trace"] }) }),
    ]);
    const login = await slot.findByTestId("status-login");
    expect(login.textContent).toBe("Active");
    expect(slot.getByTestId("status-token").textContent).toBe("Missing permission Account › Workers Scripts › Read");
    expect(slot.getAllByText("Login")).toHaveLength(1);
    expect(slot.getAllByText("API token")).toHaveLength(1);
    expect(slot.getAllByText("Preferred")).toHaveLength(1);
    expect(slot.getByText("observability, scripts")).toBeTruthy();
    expect(slot.getByText("not used by remote commands")).toBeTruthy();
    expect(slot.getAllByText("checked 5 min ago")).toHaveLength(2);
  });

  it("says when a login needs signing in again, expires soon, or was never checked (and checks it once)", async () => {
    let checks = 0;
    const slot = render(
      [loginRow({ check: check({ state: "needs_sign_in" }) }), tokenRow({ check: null })],
      { "connection.check": () => { checks += 1; return view([loginRow({ check: check({ state: "needs_sign_in" }) }), tokenRow({ check: null })]); } },
    );
    expect((await slot.findByTestId("status-login")).textContent).toBe("Needs sign-in again");
    expect(slot.getByTestId("status-token").textContent).toBe("Unchecked");
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "connection.check", input: { method: "token" } }));
    await waitFor(() => expect(checks).toBe(1));
    cleanup();
    const soon = render([loginRow({ expiresAt: NOW + 2 * 24 * 3_600_000 })]);
    expect((await soon.findByTestId("status-login")).textContent).toBe("Expires in 2 days");
  });

  it("signs in: memory checkbox first, opens the link, shows the paste steps, then finishes", async () => {
    const opened: string[] = [];
    const slot = render([], {
      "login.start": () => ({ ok: true, authorizeUrl: AUTHORIZE, redirectUri: REDIRECT, scopes: ["offline_access"], expiresAt: Date.now() + 600_000, replacesLogin: false }),
      "login.finish": () => ({ ok: true, view: view([loginRow()]), notes: [] }),
    }, (url) => { opened.push(url); return true; });
    await openMenu(slot, "Add account");
    fireEvent.click(await slot.findByRole("menuitem", { name: /Sign in with Cloudflare/ }));
    const dialog = await slot.findByRole("dialog");
    expect(within(dialog).getByText(/page that does not load/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Also allow Agent Memory" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue to Cloudflare" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "login.start", input: { memory: true } }));
    expect(opened).toEqual([AUTHORIZE]);
    expect((await within(dialog).findByRole("textbox", { name: "Cloudflare sign-in link" }) as HTMLInputElement).value).toBe(AUTHORIZE);
    expect(within(dialog).getByRole("note").textContent).toMatch(/will not load\. Copy the whole address from the address bar/);
    expect(within(dialog).getByText(/Link expires in (9|10):\d\d/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy sign-in link" }));
    await waitFor(() => expect(slot.experimental_clipboardWrites).toContainEqual({ text: AUTHORIZE }));

    const pasted = `${REDIRECT}?code=the-code&state=s`;
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Address Cloudflare sent you to" }), { target: { value: `  ${pasted} ` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "login.finish", input: { pasted } }));
    expect(await within(dialog).findByText("Signed in: Acme Prod")).toBeTruthy();
  });

  it("explains a state mismatch and keeps the paste open; an expired attempt offers Start over", async () => {
    let finishes = 0;
    const expiresAt = Date.now() + 600_000;
    const slot = render([], {
      "login.start": () => ({ ok: true, authorizeUrl: AUTHORIZE, redirectUri: REDIRECT, scopes: [], expiresAt, replacesLogin: true }),
      "login.finish": () => {
        finishes += 1;
        return finishes === 1
          ? { ok: false, error: { reason: "state_mismatch", message: "this address is from a different login attempt (state mismatch)", hint: "Run `bb think login`" }, pendingExpiresAt: expiresAt }
          : { ok: false, error: { reason: "login_expired", message: "the login attempt expired", hint: null }, pendingExpiresAt: null };
      },
    });
    await openMenu(slot, "Add account");
    fireEvent.click(await slot.findByRole("menuitem", { name: /Sign in with Cloudflare/ }));
    const dialog = await slot.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue to Cloudflare" }));
    expect(await within(dialog).findByText("Finishing replaces the login stored now.")).toBeTruthy();
    const input = within(dialog).getByRole("textbox", { name: "Address Cloudflare sent you to" });
    fireEvent.change(input, { target: { value: `${REDIRECT}?code=a&state=old` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/older sign-in attempt/);
    expect((input as HTMLInputElement).value).toBe("");
    expect((input as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: `${REDIRECT}?code=a&state=s` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/sign-in expired/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Start over" }));
    expect(await within(dialog).findByRole("button", { name: "Continue to Cloudflare" })).toBeTruthy();
  });

  it("says plainly when the browser did not open and when Cloudflare refused the code", async () => {
    const slot = render([], {
      "login.start": () => ({ ok: true, authorizeUrl: AUTHORIZE, redirectUri: REDIRECT, scopes: [], expiresAt: Date.now() + 600_000, replacesLogin: false }),
      "login.finish": () => ({ ok: false, error: { reason: "invalid_grant", message: "code exchange refused: invalid_grant", hint: null }, pendingExpiresAt: null }),
    }, () => false);
    await openMenu(slot, "Add account");
    fireEvent.click(await slot.findByRole("menuitem", { name: /Sign in with Cloudflare/ }));
    const dialog = await slot.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue to Cloudflare" }));
    expect(await within(dialog).findByText(/did not open the link/)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Address Cloudflare sent you to" }), { target: { value: "bogus" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/refused the code.*code exchange refused: invalid_grant/);
    expect(within(dialog).queryByRole("button", { name: "Finish sign-in" })).toBeNull();
  });

  it("connects an API token and shows the server's error with its hint", async () => {
    let calls = 0;
    const slot = render([], {
      "token.connect": () => {
        calls += 1;
        return calls === 1
          ? { ok: false, error: { reason: "account_required", message: "this token sees 2 accounts", hint: "Pass one with --account: 023e… Acme Prod" } }
          : { ok: true, view: view([tokenRow()]), notes: [] };
      },
    });
    await openMenu(slot, "Add account");
    fireEvent.click(await slot.findByRole("menuitem", { name: /Use an API token/ }));
    const dialog = await slot.findByRole("dialog");
    const token = within(dialog).getByLabelText("API token") as HTMLInputElement;
    expect(token.type).toBe("password");
    fireEvent.change(token, { target: { value: " cfut_token_value " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/sees 2 accounts.*Acme Prod/);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Account id (optional)" }), { target: { value: "nope" } });
    expect((within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Account id (optional)" }), { target: { value: ACCOUNT } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "token.connect", input: { token: "cfut_token_value", accountId: ACCOUNT } }));
    expect(await within(dialog).findByText("Connected: Acme Prod")).toBeTruthy();
  });

  it("row menu: prefer, check now, sign in again and remove with a confirm", async () => {
    let current = view([loginRow({ preferred: true }), tokenRow({ inUse: false })]);
    const slot = render([], {
      "connection.get": () => current,
      "connection.prefer": () => (current = view([loginRow({ inUse: false }), tokenRow({ preferred: true })], { preferred: "token" })),
      "connection.check": () => current,
      "token.remove": () => (current = view([loginRow()])),
      "login.start": () => ({ ok: true, authorizeUrl: AUTHORIZE, redirectUri: REDIRECT, scopes: [], expiresAt: Date.now() + 600_000, replacesLogin: true }),
    });
    await openMenu(slot, "Actions: Acme Prod (Login)");
    expect((await slot.findByRole("menuitem", { name: "Use for remote commands" })).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(slot.getByRole("menuitem", { name: "Check now" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "connection.check", input: { method: "login" } }));

    await openMenu(slot, "Actions: Acme Prod (API token)");
    expect(slot.queryByRole("menuitem", { name: "Sign in again" })).toBeNull();
    fireEvent.click(await slot.findByRole("menuitem", { name: "Use for remote commands" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "connection.prefer", input: { method: "token" } }));
    await waitFor(() => expect(slot.getAllByText("Preferred")).toHaveLength(1));

    await openMenu(slot, "Actions: Acme Prod (Login)");
    fireEvent.click(await slot.findByRole("menuitem", { name: "Sign in again" }));
    const again = await slot.findByRole("dialog");
    expect(within(again).getByText("Sign in to Cloudflare again")).toBeTruthy();
    fireEvent.click(within(again).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

    await openMenu(slot, "Actions: Acme Prod (API token)");
    fireEvent.click(await slot.findByRole("menuitem", { name: "Remove…" }));
    const confirm = await slot.findByRole("dialog");
    expect(within(confirm).getByText(/stays valid at Cloudflare/)).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "token.remove")).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "token.remove", input: null }));
    await waitFor(() => expect(slot.queryByTestId("status-token")).toBeNull());
  });

  it("removing the login reports a failed revoke and refetches on the realtime channel", async () => {
    let rows = [loginRow()];
    const slot = render([], {
      "connection.get": () => view(rows),
      "login.remove": () => ({ view: view([]), revoked: false, detail: "network error" }),
    });
    await openMenu(slot, "Actions: Acme Prod (Login)");
    fireEvent.click(await slot.findByRole("menuitem", { name: "Remove…" }));
    fireEvent.click(within(await slot.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    expect((await slot.findByText(/revoking it at Cloudflare failed \(network error\)/)).textContent).toMatch(/30 days/);
    rows = [tokenRow()];
    await slot.emitRealtime("connection", {});
    expect(await slot.findByTestId("status-token")).toBeTruthy();
  });
  it("offers Start over when a failed exchange consumed the attempt, and when another tab started a newer one", async () => {
    const expiresAt = Date.now() + 600_000;
    let pendingLogin: ConnectionsView["pendingLogin"] = null;
    const slot = render([], {
      "connection.get": () => view([], { pendingLogin }),
      "login.start": () => {
        pendingLogin = { expiresAt, memory: false };
        return { ok: true, authorizeUrl: AUTHORIZE, redirectUri: REDIRECT, scopes: [], expiresAt, replacesLogin: false };
      },
      "login.finish": () => ({ ok: false, error: { reason: "network", message: "POST https://mcp.cloudflare.com/token failed: reset", hint: null }, pendingExpiresAt: null }),
    });
    await openMenu(slot, "Add account");
    fireEvent.click(await slot.findByRole("menuitem", { name: /Sign in with Cloudflare/ }));
    const dialog = await slot.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue to Cloudflare" }));
    const input = await within(dialog).findByRole("textbox", { name: "Address Cloudflare sent you to" });
    fireEvent.change(input, { target: { value: `${REDIRECT}?code=a&state=s` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect(await within(dialog).findByText(/can no longer be finished/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Finish sign-in" })).toBeNull();
    expect((input as HTMLInputElement).disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "Start over" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Continue to Cloudflare" }));
    expect(await within(dialog).findByRole("button", { name: "Finish sign-in" })).toBeTruthy();
    pendingLogin = { expiresAt: expiresAt + 60_000, memory: false };
    await slot.emitRealtime("connection", {});
    expect(await within(dialog).findByText(/newer sign-in was started in another tab or the terminal/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Finish sign-in" })).toBeNull();
    expect(slot.rpcCalls.filter((call) => call.method === "login.finish")).toHaveLength(1);
  });
});
