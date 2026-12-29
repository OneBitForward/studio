#!/usr/bin/env node
// A throwaway listener for the live verification of remote access (docs/console-remote.md, "Live
// verification"). It prints every request it receives (method, path and all headers) and answers with a
// tiny page that has a form, so a POST from the phone's browser shows its Origin and Sec-Fetch-Site too.
//
//   node scripts/serve-header-echo.mjs            listens on 127.0.0.1, on a random high port
//
// It binds 127.0.0.1 only and never the Console's ports (4317, 4318). It changes nothing: putting it behind
// Tailscale Serve is a separate, temporary step the Director approves and runs himself (the commands are
// printed). Stop it with Ctrl-C. Node built-ins only. What it prints includes your Tailscale login: it stays
// in this terminal; do not paste it anywhere public.
import { createServer } from "node:http";

const AVOID = new Set([4317, 4318]);
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Header echo</title></head>
<body><h1>Header echo</h1><p>This request's headers are printed in the terminal.</p>
<form method="post" action="/post"><input type="hidden" name="x" value="1"><button type="submit">Send a POST</button></form></body></html>
`;

export function echoServer(log = (s) => process.stdout.write(s)) {
  let n = 0;
  return createServer((req, res) => {
    const lines = [`--- request ${++n}: ${req.method} ${req.url}`];
    // rawHeaders keeps every header as sent, in order, including repeats (Node joins some of them in req.headers).
    // A name already printed for this request (in any case) is marked "(repeat)", so two Tailscale-User-Login
    // lines cannot be mistaken for one.
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const again = seen.has(name.toLowerCase());
      seen.add(name.toLowerCase());
      lines.push(`${again ? "(repeat) " : ""}${name}: ${JSON.stringify(req.rawHeaders[i + 1])}`);
    }
    log(`${lines.join("\n")}\n`);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; form-action 'self'", "Cache-Control": "no-store" });
      res.end(PAGE);
    });
  });
}

// listen: a random port on 127.0.0.1 that is not one of the Console's.
export async function listen(server) {
  for (;;) {
    await new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", fail);
        done();
      });
    });
    if (!AVOID.has(server.address().port)) return server.address().port;
    await new Promise((done) => server.close(done));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = echoServer();
  const port = await listen(server);
  process.stdout.write(`Header echo on http://127.0.0.1:${port} (Ctrl-C to stop)
Only after you approve a temporary serve config, in your own terminal (remote access must be off, and
tailscale serve status --json must print {} first):
  tailscale serve --bg --https=443 http://127.0.0.1:${port}
and when you are done (this removes the whole port 443 listener):
  tailscale serve --https=443 off
`);
}
