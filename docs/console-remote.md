# Studio Console from your phone (Tailscale)

You can open Studio Console on your phone, or another device of yours, over Tailscale. There is no sign-in step: your Tailscale login and a short list of devices you chose are the sign-in, and the Console checks both on every request.

- The Console still listens on `127.0.0.1` only. Tailscale Serve forwards `https://<name>.ts.net` (this machine's Tailscale name) to it. Funnel, which would put it on the public internet, is never used.
- Only you turn it on or off, at this machine's terminal: `studio console remote on|off|status`. The commands refuse to run in an agent or CI session, and Claude Code's deny rules block `studio console remote`, `studio dashboard remote`, `tailscale serve` and `tailscale funnel` for agents (`config/claude-permissions.json`).
- There is no web control to turn it on. Console → Settings shows a read-only Remote access row: on or off, the address, the allowed devices, and the commands to copy.

## Set it up (five steps)

1. Install Tailscale on this machine and on your phone, and sign in to the same tailnet with the same account on both (`studio doctor` checks `tailscale`).
2. Turn on MagicDNS and HTTPS certificates for the tailnet in the Tailscale admin console (DNS page). The first `remote on` tells you if HTTPS is still off and waits while you turn it on.
3. Make sure nothing else is served on this machine: `tailscale serve status` should show nothing. Remote access must be the only Serve setting; `remote on` refuses otherwise and says what to remove.
4. Run `studio console remote on` in a terminal on this machine. It lists your devices that are signed in as you and not tagged, and asks which may use the Console (type the numbers; there is no "all" default). Or name them: `studio console remote on --device <name> --device <name>`. It stores this machine's ts.net name, your Tailscale login and, for each device, its stable node ID, name and tailnet addresses, then sets up the one Serve handler and prints the address.
5. On the phone, with Tailscale on, open the address it printed (`https://<name>.ts.net/`) and add it to the home screen if you like. The first page you open starts the session.

Check it any time with `studio console remote status` or `studio doctor`.

## Change the device list or turn it off

- **Remove a device, or add one:** run `studio console remote on` again and choose the new list. The Serve handler stays as it is; only the stored list changes, and the Console uses the new list within a second. A device that is not on the list gets 403, even with a session it had before.
- **Lost phone:** remove it from the list as above, and remove it from the tailnet in the Tailscale admin console.
- **Turn it off:** `studio console remote off`. It removes the stored settings first, so the Console stops answering the ts.net address at once (421, as for any unknown address), then removes the Serve handler it created. It looks for that handler under the name and port stored by `remote on` as well as the current ones, so a renamed machine or a changed Console port does not leave it behind. The command it runs, `tailscale serve --https=443 off`, removes this machine's **whole port 443 listener**, not only the Console's path: that is safe because `remote on` refuses to start next to any other Serve setting and doctor fails while there is one, so the listener holds nothing else. (`tailscale serve --help` documents no way to remove a single path.) Serve settings on other ports stay as they are. Afterwards it reads the Serve config again; if anything still forwards to the stored or current Console port, it says "still forwards", names it and exits 1. The settings stay removed in that case on purpose: the Console refuses those requests (421) whatever Serve does, and keeping the settings would keep your devices let in after you asked for the opposite.

## Recommendations

- **Turn on Tailnet Lock** (Tailscale admin console → Settings → Tailnet Lock). Then a new device needs a signature from one of your trusted devices, so a takeover of your Tailscale or identity-provider account alone cannot add a device to your tailnet.
- **Keep key expiry on** for your devices (the default), so a device you forgot about drops out.
- **Tag servers.** A server signed in as you carries your identity, so Tailscale would vouch for requests from it with your login. The Console still refuses it (it is not on your list), and `studio doctor` warns about each of your untagged devices that is not on the list: "tag servers so they carry no user identity, or leave as is: they get 403". A tagged node carries no user identity at all.

## What the Console checks

For every request whose `Host` is the stored ts.net name (with or without `:443`):

1. `Tailscale-User-Login` must equal the stored login exactly (case-sensitive), and the request must come from an allowlisted device: the **last** entry of `X-Forwarded-For` (the one Serve adds; anything before it could come from the client) must be one of the stored addresses. Otherwise 403 with a fixed page. Static files are no exception. The stored settings are read again at most every second, so `remote off` or a shorter list applies at once.
2. Defence in depth: every 30 seconds the Console reads `tailscale status --json` (read-only). A listed device that is gone, is no longer yours, or whose address now belongs to another node, is refused. If the status cannot be read, the last view counts for five minutes, then only the stored list applies (doctor reports a device that changed).
3. The session is separate from the one on the machine, and belongs to one `remote on`: turning it off and on again ends every earlier remote session. it is minted only on `GET /` when there is no valid session cookie, the identity check passed, `Sec-Fetch-Site` is `none`, `same-origin` or missing, and it is not a prefetch or prerender (`Sec-Purpose`, `Purpose`). It is bound to the login and the device it was minted for. The cookie is `__Host-studio_session; Secure; HttpOnly; SameSite=Strict; Path=/`. Other `*.ts.net` nodes are the same site as this one, so the `__Host-` prefix keeps them from setting or overwriting it. A local session cookie is never accepted on the ts.net address, nor a remote one on `127.0.0.1`. A cookie alone is never enough: the identity check runs on every request too. The identity header never replaces the cookie, the Origin check or the CSRF token.
4. A POST needs `Origin: https://<name>` exactly, `Sec-Fetch-Site: same-origin` (required, not optional, over Tailscale) and the CSRF token. On `127.0.0.1` and `localhost` the Origin must likewise be the request's own address (`http://127.0.0.1:<port>` or `http://localhost:<port>`, never the other spelling).
5. On the ts.net address the launch key (`?k=`), tickets (`?t=`), `/console/identify` and the `file:`-launch cross-site exception are refused (403). They are for this machine only.
6. `X-Forwarded-Host` and `X-Forwarded-Proto` are never trusted. A request with the Host `127.0.0.1:<port>` or `localhost:<port>` that carries any `X-Forwarded-*`, `Forwarded` or `Tailscale-*` header gets 421, like an unknown Host: a browser on this machine never sends them, so it came through a proxy such as Serve with a forged Host. That covers every path, including `/console/identify`, `?k=`, tickets, static files and `/speculation-rules.json`.
7. The menu's prefetch ([instant navigation](doctor-and-console.md)) works the same over the ts.net address: the 421 rule and the identity check above run first, so a refused device gets nothing, not even `/speculation-rules.json`. Signed-in pages name the rules file in the `Speculation-Rules` header; the sign-in and refused pages do not. A prefetch or prerender (`Sec-Purpose`, `Purpose`) reaches only the listed pages with a valid remote session (anything else gets 503), and never mints, renews or replaces a session.
8. High-stakes approvals are allowed from a listed device, with the same two-step confirm as at the machine. Telegram rules do not change. Answers and withdrawals made over Tailscale record `confirm.method: "console-remote"` and the device name; Mark as checked records `via: "console-remote"` and `device` in the confirmations audit. They count exactly like Console answers.

The stored settings are `STUDIO_STATE_DIR/console/remote.json` (0600 in a 0700 folder of yours, never a symbolic link). They are not a `studio config` key, because agents may run `studio config set`.

## What the health check checks

`studio doctor` (`console-remote`, read-only: `tailscale status --json` and `tailscale serve status --json` only):

- **On:** fail unless this machine's whole Serve config is exactly one web handler, `<name>:443` → `http://127.0.0.1:<console port>`: no other ports or paths, no plain HTTP (`--http`), no TCP or TLS-terminated TCP forwarders, no Services, no app capabilities, Funnel off everywhere, no foreground `tailscale serve` session. Fail when Tailscale is not running, when this machine's Tailscale name is not the stored one, or when the Console's port changed. Warn for each of your untagged devices that is not on the list (`console-remote-unlisted-<name>`) and for each listed device that no longer exists or has other addresses (`console-remote-stale-<name>`).
- **Off:** fail if any Serve handler forwards to the Console's port. Otherwise warn when the Serve config is not empty or Funnel is on anywhere: something else on this machine is shared over Tailscale (Funnel: on the public internet), and `remote on` would refuse to start next to it.

## Residual risks

- An app or malware on a listed phone can drive the Console as you, while the phone is on the list.
- A takeover of your Tailscale or identity-provider account could add a device to the tailnet. It would still not be on the Console's list, but it could carry your login; with Tailnet Lock it cannot join without a signature. Keep key expiry on.
- A lost, unlocked phone can use the Console until you remove it from the list (or from the tailnet).
- The Console relies on Serve to strip client-supplied `Tailscale-User-*` headers and to add the real source address to `X-Forwarded-For` (see the checklist below). If Serve did not, the checks above would not hold.
- A device of yours on the tailnet that is not on the list can reach Serve and gets 403. Serve picks its handler by the TLS name and passes the Host header through, so a device on the tailnet can send `Host: 127.0.0.1:<port>`. Serve adds `X-Forwarded-For` and (for a user's device) `Tailscale-User-*` to every request it forwards, so the Console answers such a request 421 (checklist steps 6 and 9). The residual: this relies on Serve always adding one of those headers. If a Serve version forwarded a request with none of them, it would look local: it would still need the local session cookie, which only this machine's browser has.

## Live verification

What only a real Serve session can confirm. The code isolates each assumption in one small function of `lib/console-remote.js` (`isRemoteHost`, `sourceAddress`, `remoteIdentity`, `serveProblems`), with tests against stubs. Run this once, before relying on remote access, and again after a major Tailscale update. Remote access must be off (`studio console remote status`), and `tailscale serve status --json` must print exactly `{}` before step 1 (nothing else is shared; step 7 removes the whole port 443 listener). Steps 1 and 7 change Tailscale's config: they are yours to approve and run; agents never run them.

0. In a terminal on this machine: `node scripts/serve-header-echo.mjs`. It binds `127.0.0.1` on a random high port (never 4317 or 4318), prints every request's headers, and prints the two commands below with its port `P`.
1. `tailscale serve --bg --https=443 http://127.0.0.1:P`, then `tailscale serve status --json`.
   Expected: exactly `{"TCP":{"443":{"HTTPS":true}},"Web":{"<name>.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:P"}}}}}` (the shape `serveProblems` accepts, with `Proxy` exactly as given). If it differs, the doctor check and `remote on` need the real shape before use.
2. **Identity headers and Host.** On the phone (Tailscale on), open `https://<name>.ts.net/` in Safari. Expected in the terminal:
   - `Host: "<name>.ts.net"` or `"<name>.ts.net:443"` (both accepted);
   - exactly one `Tailscale-User-Login`, equal byte for byte to your login as `tailscale status --json` shows it (`User[<Self.UserID>].LoginName`), plain ASCII with no encoding (a non-ASCII login would arrive RFC 2047-encoded; `remote on` refuses such a login); also `Tailscale-User-Name` and `Tailscale-User-Profile-Pic`;
   - `X-Forwarded-For` holding the phone's tailnet address as `tailscale status` lists it (IPv4 or IPv6), as its only or last entry;
   - `Sec-Fetch-Site: "none"`.
3. **Origin on POST.** On the phone, tap "Send a POST". Expected: `Origin: "https://<name>.ts.net"` (no port) and `Sec-Fetch-Site: "same-origin"`.
4. **Serve strips client-supplied identity headers and appends (or replaces) X-Forwarded-For.** From another device of yours on the tailnet (a laptop; or the iPhone Shortcuts app, "Get Contents of URL" with headers): `curl -sS -H 'Tailscale-User-Login: forged@example.com' -H 'Tailscale-User-Name: Forged' -H 'X-Forwarded-For: 203.0.113.9' https://<name>.ts.net/`, then once more with two of them: `curl -sS -H 'Tailscale-User-Login: forged@example.com' -H 'Tailscale-User-Login: other@example.com' https://<name>.ts.net/`. The listener marks a header name it has already printed for the same request with `(repeat)`. Expected, both times: exactly one `Tailscale-User-Login` line and no `(repeat)` on it, your real login (never a forged one), and `X-Forwarded-For` either only that device's tailnet address or `203.0.113.9, <its address>` (Serve's entry last). If the forged login reaches the listener, do not turn remote access on. If `X-Forwarded-For` is missing, the per-device check cannot work as built: the fallback is a tailnet policy grant that allows `tcp:443` on this machine only from the chosen devices, with a code change so the Console accepts a request without `X-Forwarded-For` and doctor warns that it cannot confirm the grant (not built; a follow-up PR).
5. **A tagged source carries no user headers.** From a tagged node, if you have one: `curl -sS https://<name>.ts.net/`. Expected: no `Tailscale-User-*` headers at all (the Console then refuses it).
6. **A forged Host.** From another device of yours: `curl -sS -H 'Host: 127.0.0.1:4317' https://<name>.ts.net/` and `curl -sS -H 'Host: 127.0.0.1:4317' https://<name>.ts.net/console/identify`. Expected: Serve does not forward them (an error or 404), or the listener shows `Host: "127.0.0.1:4317"` together with `X-Forwarded-For` (and `Tailscale-User-*`): those headers are what make the Console answer 421 (step 9 checks it). If the listener shows the forged Host with none of them, do not turn remote access on: see the residual above.
7. Clean up: `tailscale serve --https=443 off`, then `tailscale serve status --json` shows `{}`. Stop the listener with Ctrl-C. `tailscale funnel status` shows nothing.
8. Then for real: `studio console remote on`, open the address on the phone (Needs you loads), and `studio console remote status` shows PASS.
9. **Against the real Console**, with remote access on for the phone only:
   - from another device of yours that is not on the list (a laptop): `curl -sS -o /dev/null -w '%{http_code}\n' https://<name>.ts.net/` prints `403`;
   - from that device, the forged Host of step 6 on `/` and on `/console/identify`: both print `421`;
   - run `studio console remote on` again and leave the phone out (choose another device, or the laptop): within a few seconds a reload on the phone gets 403;
   - `studio console remote off`: the next request from any device gets 421 (or a Serve error once the handler is gone), and `tailscale serve status --json` prints `{}`;
   - turn it on again for the phone, then open the Console from the home-screen web app (not Safari) as the first load: the page loads and stays signed in on the next tap (it minted its own session; a session from before `off` no longer counts).

## How it fits

- `lib/console-remote.js`: the stored settings, the binary lookup (`tailscale` on `PATH`, then `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, then `/usr/bin/tailscale`; never from a setting), the parsing of `status --json` and `serve status --json`, the request checks, the doctor findings and the commands.
- `dashboard/server.js`: decides per request whether it is local or remote, keeps the two session stores apart, and records the provenance.
- [docs/threat-model.md](threat-model.md) says what this defends against.
