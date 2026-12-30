// Fixtures for remote access (lib/console-remote.js). The SHAPE of `tailscale status --json` is the one a real
// Tailscale 1.106 prints (read-only); every value is made up: example names, 100.64.0.0/10 and fd7a:115c:a1e0::/48
// addresses (Tailscale's ranges, no real node), fake IDs and logins. The serve config's shape is Tailscale's
// ipn.ServeConfig (TCP, Web, AllowFunnel, Services, Foreground); a node without serve settings prints {}.
// The shape a real `tailscale serve --bg --https=443 <url>` leaves is in the live verification checklist
// (docs/console-remote.md).
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NAME = "studio-mac.example-tailnet.ts.net";
export const LOGIN = "director@example.com";
export const PORT = 49999; // only a number in settings: nothing listens on it
export const PHONE = { id: "nPHONE01CNTRL", name: "phone", ips: ["100.64.0.10", "fd7a:115c:a1e0::a"] };
export const TABLET = { id: "nTABLET1CNTRL", name: "tablet", ips: ["100.64.0.11", "fd7a:115c:a1e0::b"] };
export const SERVER = { id: "nSERVER1CNTRL", name: "build-server", ips: ["100.64.0.12", "fd7a:115c:a1e0::c"] };

const peer = (d, { userId = 1001, tags, os = "iOS", online = true } = {}) => ({
  ID: d.id, NodeID: 1, PublicKey: "nodekey:0000", HostName: d.name, DNSName: `${d.name}.example-tailnet.ts.net.`, OS: os, UserID: userId,
  TailscaleIPs: d.ips, AllowedIPs: d.ips.map((ip) => `${ip}/${ip.includes(":") ? 128 : 32}`), Addrs: null, CurAddr: "", Relay: "", PeerRelay: "",
  RxBytes: 0, TxBytes: 0, Created: "2026-01-01T00:00:00Z", LastWrite: "0001-01-01T00:00:00Z", LastSeen: "0001-01-01T00:00:00Z", LastHandshake: "0001-01-01T00:00:00Z",
  Online: online, ExitNode: false, ExitNodeOption: false, LastProtocol: "", Active: false, PeerAPIURL: [], TaildropTarget: 0, NoFileSharingReason: "",
  InNetworkMap: true, InMagicSock: true, InEngine: true, KeyExpiry: "2027-06-01T00:00:00Z", ...(tags ? { Tags: tags } : {}),
});

// status: the Director's Mac (user 1001) with a phone and a tablet (his, untagged), an untagged server of
// his, a tagged CI node and someone else's laptop.
export function status({ backend = "Running", peers, selfName = NAME, selfTags } = {}) {
  const list = peers ?? [
    peer(PHONE),
    peer(TABLET, { os: "iOS", online: false }),
    peer(SERVER, { os: "linux" }),
    peer({ id: "nTAGGED1CNTRL", name: "ci-runner", ips: ["100.64.0.13", "fd7a:115c:a1e0::d"] }, { tags: ["tag:ci"], userId: 2002, os: "linux" }),
    peer({ id: "nOTHER01CNTRL", name: "guest-laptop", ips: ["100.64.0.14", "fd7a:115c:a1e0::e"] }, { userId: 3003, os: "windows" }),
  ];
  return {
    Version: "1.106.7-t0000000-g0000000", TUN: false, BackendState: backend, HaveNodeKey: true, AuthURL: "", TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"],
    Self: {
      ID: "nSELF001CNTRL", NodeID: 1, PublicKey: "nodekey:0000", HostName: "studio-mac", DNSName: `${selfName}.`, OS: "macOS", UserID: 1001,
      TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"], AllowedIPs: [], Addrs: [], CurAddr: "", Relay: "", PeerRelay: "", RxBytes: 0, TxBytes: 0,
      Created: "2026-01-01T00:00:00Z", LastWrite: "0001-01-01T00:00:00Z", LastSeen: "0001-01-01T00:00:00Z", LastHandshake: "0001-01-01T00:00:00Z",
      Online: true, ExitNode: false, ExitNodeOption: false, Active: false, PeerAPIURL: [], TaildropTarget: 0, NoFileSharingReason: "",
      Capabilities: [], CapMap: {}, InNetworkMap: true, InMagicSock: false, InEngine: false, KeyExpiry: "2027-06-01T00:00:00Z", ...(selfTags ? { Tags: selfTags } : {}),
    },
    Health: [],
    MagicDNSSuffix: "example-tailnet.ts.net",
    CurrentTailnet: { Name: "example-tailnet", StableID: "T0000", MagicDNSSuffix: "example-tailnet.ts.net", MagicDNSEnabled: true },
    CertDomains: [NAME],
    Peer: Object.fromEntries(list.map((p, i) => [`nodekey:${i}`, p])),
    User: {
      1001: { ID: 1001, LoginName: LOGIN, DisplayName: "Director", ProfilePicURL: "" },
      2002: { ID: 2002, LoginName: "tagged-devices", DisplayName: "Tagged Devices", ProfilePicURL: "" },
      3003: { ID: 3003, LoginName: "guest@example.org", DisplayName: "Guest", ProfilePicURL: "" },
    },
    ClientVersion: { RunningLatest: true },
  };
}
export { peer };

// ours: exactly the Console's one handler.
export const ours = (port = PORT, name = NAME) => ({ TCP: { 443: { HTTPS: true } }, Web: { [`${name}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } } });

export const settings = (over = {}) => ({ v: 1, name: NAME, login: LOGIN, port: PORT, devices: [PHONE], at: "2026-12-29T10:00:00.000Z", ...over });

// stubTailscale DIR: a fake tailscale CLI (a node script) that answers from DIR/ts.json and logs every call
// to DIR/ts-calls.log. It changes only its own JSON file: serve --bg --https=443 URL sets the Console's
// handler (or what ts.json's "applyShape" says), serve --https=443 off removes the 443 web handler and listener.
export function stubTailscale(dir) {
  const bin = join(dir, "tailscale");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
fs.appendFileSync(here + "/ts-calls.log", JSON.stringify(a) + "\\n");
const s = JSON.parse(fs.readFileSync(here + "/ts.json", "utf8"));
const save = () => fs.writeFileSync(here + "/ts.json", JSON.stringify(s));
const name = s.status.Self.DNSName.replace(/\\.$/, "");
const is = (...x) => x.length === a.length && x.every((v, i) => v === a[i]);
if (is("status", "--json")) { if (s.statusFails) process.exit(1); process.stdout.write(JSON.stringify(s.status)); process.exit(0); }
if (is("serve", "status", "--json")) { if (s.serveFails) process.exit(1); process.stdout.write(JSON.stringify(s.serve)); process.exit(0); }
if (a.length === 4 && a[0] === "serve" && a[1] === "--bg" && a[2] === "--https=443") {
  if (s.applyFails) process.exit(1);
  const shape = s.applyShape ?? { TCP: { 443: { HTTPS: true } }, Web: { [name + ":443"]: { Handlers: { "/": { Proxy: a[3] } } } } };
  s.serve = { ...s.serve, TCP: { ...(s.serve.TCP || {}), ...shape.TCP }, Web: { ...(s.serve.Web || {}), ...shape.Web } };
  save(); process.exit(0);
}
if (is("serve", "--https=443", "off")) {
  if (s.offFails) process.exit(1);
  if (s.serve.Web) delete s.serve.Web[name + ":443"];
  if (s.serve.TCP) delete s.serve.TCP["443"];
  save(); process.exit(0);
}
process.exit(9);
`);
  chmodSync(bin, 0o755);
  return bin;
}
