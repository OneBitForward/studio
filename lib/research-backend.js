// The Market Analyst's web tools: which tools the research session gets, and how the research hook reads their
// input and output. One small interface, so the search backend can change again without touching the hook's rules
// (lib/research-hook.js), the launch (lib/research.js) or the document (lib/research-doc.js). Node built-ins only.
//
// The backend today: Claude Code's built-in WebSearch and WebFetch, on the research session's own Claude
// subscription login. What Claude Code 2.1.352 does with them (checked with the real binary against a local
// stand-in for the API and for web pages, test/research-e2e.test.js; see docs/threat-model.md):
//   WebSearch  input { query, allowed_domains?, blocked_domains? } signed out; a signed-in session may also get a
//              `mode`: "standard" (the normal search, quick and cheap) or "extended" ("a thorough, fresh search at
//              several times the cost and latency"), from the tool description in the 2.1.352 binary; it is not in
//              the schema a signed-out session sees, so it comes with the login's feature settings. Claude Code sends the query to the model in a
//              request of its own with Anthropic's server-side web search tool (up to 8 searches, worded by that
//              model, which sees only "Perform a web search for the query: <query>"), so the search runs at
//              Anthropic. The PostToolUse response is { query, results: [{ tool_use_id, content: [{ title, url }] }
//              | "<that model's summary>"], durationSeconds, searchCount }: the result addresses are structured.
//   WebFetch   input { url, prompt, offset? }. Claude Code first asks Anthropic about the page's domain
//              (https://api.anthropic.com/api/web/domain_info?domain=<host>), then fetches the page from this machine
//              (http is upgraded to https; localhost and names without a dot are refused). A redirect to the same
//              host, or to its www. variant either way, is followed by Claude Code itself, which resolves the name
//              again; one to another port, to http or to another host is not followed but reported as text
//              (test/research-e2e.test.js records it). It turns the
//              page into Markdown and has a model answer the prompt on at most 100000 characters of it. The
//              response is { bytes, code, codeText, result, durationMs, url }; a fetch that fails reaches the hook
//              as PostToolUseFailure. It has no private-address check of its own (it connected to 127.0.0.1), and
//              a hook cannot pin the address it connects to (updatedInput carries a URL, and https with its
//              certificate check is what ties the URL's name to the server reached).
//   A PreToolUse updatedInput replaces the input (checked); a PostToolUse hook cannot change these tools' output.
import { normaliseUrl } from "./web-policy.js";

export const SEARCH_TOOL = "WebSearch";
export const FETCH_TOOL = "WebFetch";
export const TOOLS = Object.freeze([SEARCH_TOOL, FETCH_TOOL]);
// The --tools value of the launch: exactly these built-in tools.
export const CLI_TOOLS = TOOLS.join(",");
// The research session's MCP config: no servers (with --strict-mcp-config, none from anywhere else load either).
export const emptyMcpConfig = () => ({ mcpServers: {} });
// Who gets the search queries, in the Director's words (notices, the privacy note, the document).
export const SEARCH_PROVIDER = "Anthropic's web search";
// The most a WebFetch prompt may hold (it goes to the model that reads the page, not to the site).
export const PROMPT_MAX = 500;

const plainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The web search's `mode` values (see above), and the ones the research uses: "standard" only. "extended" widens
// what the service fetches and costs several times as much; it is refused with a message that says to use
// "standard". A mode the harness does not know is refused.
export const SEARCH_MODES = Object.freeze(["standard", "extended"]);
export const SEARCH_MODES_ALLOWED = Object.freeze(["standard"]);

// A key name as it may stand in a refusal and in the run's record: plain characters, short. Never a value.
export const keyName = (k) => String(k).replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 40);
const keyList = (keys) => keys.slice(0, 5).map(keyName).join(", ");

/**
 * searchInput(input) -> { input: { query, mode? } } when the WebSearch arguments are a query and, when the tool
 * has one, an allowed mode, passed on unchanged; else { problem, keys }. Domain filters are refused: they are
 * free text the model writes that leaves the machine with the search, and the research has no use for them. A
 * refusal names the keys it refused (never their values), so a real run's record says what went wrong.
 */
export function searchInput(input) {
  if (!plainObject(input)) return { problem: "the web search takes a query", keys: [] };
  const keys = Object.keys(input);
  const filters = keys.filter((k) => k === "allowed_domains" || k === "blocked_domains");
  if (filters.length) return { problem: `the web search takes a query (and its mode) only, without domain filters (refused: ${keyList(filters)})`, keys: filters.map(keyName) };
  const other = keys.filter((k) => k !== "query" && k !== "mode");
  if (other.length) return { problem: `the web search takes query and mode only (refused: ${keyList(other)})`, keys: other.map(keyName) };
  if ("mode" in input) {
    if (!SEARCH_MODES.includes(input.mode)) return { problem: `the web search's mode is one of ${SEARCH_MODES.map((m) => `"${m}"`).join(", ")}; use "standard"`, keys: ["mode"] };
    if (!SEARCH_MODES_ALLOWED.includes(input.mode)) return { problem: `the research uses mode "standard" only (not "${input.mode}"); search again with mode "standard"`, keys: ["mode"] };
  }
  return { input: { query: input.query, ...("mode" in input ? { mode: input.mode } : {}) } };
}

/**
 * fetchInput(input) -> { url, prompt, offset? } when the WebFetch arguments are the known ones in range, else
 * { problem }. The url is checked by the hook's rules; here only its type.
 */
export function fetchInput(input) {
  if (!plainObject(input)) return { problem: "the page reader takes url and prompt", keys: [] };
  const other = Object.keys(input).filter((k) => !["url", "prompt", "offset"].includes(k));
  if (other.length) return { problem: `the page reader takes url, prompt and offset only (refused: ${keyList(other)})`, keys: other.map(keyName) };
  if (typeof input.url !== "string") return { problem: "the page reader needs a url" };
  if (typeof input.prompt !== "string" || !input.prompt.trim()) return { problem: "the page reader needs a prompt: what to find on the page" };
  if (input.prompt.length > PROMPT_MAX) return { problem: `the page reader's prompt is at most ${PROMPT_MAX} characters` };
  if (input.offset !== undefined && !(Number.isSafeInteger(input.offset) && input.offset >= 0 && input.offset <= 100_000_000)) return { problem: "offset is a character position" };
  return { url: input.url, prompt: input.prompt, ...(input.offset !== undefined ? { offset: input.offset } : {}) };
}

/**
 * searchResults(response, max) -> { ok, urls, count }: the result addresses of a WebSearch response (structured
 * results only, never addresses in the summary text a model wrote), at most max, and how many searches Claude
 * Code reports it ran for the call (searchCount). ok false: not a response of the known shape, so nothing in it
 * is accepted.
 */
export function searchResults(response, max) {
  if (!plainObject(response) || !Array.isArray(response.results)) return { ok: false, urls: [], count: 0 };
  const urls = [];
  for (const r of response.results) {
    if (!plainObject(r) || !Array.isArray(r.content)) continue;
    for (const c of r.content) {
      const u = plainObject(c) ? normaliseUrl(c.url) : null;
      if (u && !urls.includes(u)) urls.push(u);
      if (urls.length >= max) break;
    }
    if (urls.length >= max) break;
  }
  const n = response.searchCount;
  return { ok: true, urls, count: Number.isSafeInteger(n) && n >= 0 && n <= 100 ? n : 1 };
}

/**
 * fetchRead(event) -> true when a WebFetch call read a page: a PostToolUse event whose response has a 2xx code. A
 * redirect to another host (3xx, reported, not followed), an error code, a PostToolUseFailure or an unknown shape
 * is not a read.
 */
export function fetchRead(ev) {
  if (ev?.hook_event_name !== "PostToolUse") return false;
  const r = ev.tool_response;
  return plainObject(r) && Number.isSafeInteger(r.code) && r.code >= 200 && r.code < 300 && typeof r.result === "string";
}
