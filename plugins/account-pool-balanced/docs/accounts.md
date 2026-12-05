
### Antigravity sign-in

Use **Antigravity → Add → Sign in to Antigravity** in Pooler. The generated
Google OAuth URL opens through BB's normal external-browser action on the
operator's current device. This flow does not use Helium, the configured Mac
account-browser host, or the shared account-browser profile registry.

Authorize the intended personal Google account. Google redirects to its hosted
Antigravity callback page, where it displays an authorization code. Paste that
code into the same Pooler dialog and choose **Complete**. Do not paste the
callback URL itself. The server retains the PKCE session, validates callback
state/origin, exchanges the code, and stores Google credentials and project
binding server-side. The browser receives no Google tokens. Sessions expire
after ten minutes and are consumed once. This flow does not import local
browser credentials.

### Guard timing observations

Selected model flights record `guard-check` events for checks before dispatch,
after response headers and after cooldown waits. Timing measures only the actual
Guard call, using a monotonic clock; local VPN evidence and queue time are not
included. Fixed outcomes distinguish direct permission, allowed, blocked,
timeout, invalid decision, RPC failure and unavailable Guard. No raw errors,
headers or credentials are recorded. The request/account/provider identity is
inherited from the existing flight trace. Background enforcement and quota or
login checks are outside this coverage. `observations.guardChecks` summarizes
all retained events, independently of the displayed row page, within existing
journal retention and size limits. It does not reconstruct older failures or
claim provider reachability. Observer failures never change admission decisions.
