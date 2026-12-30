// Secret shapes: text that is almost always a credential. A leaf module (no imports), shared by lib/director.js
// (questions and notices) and lib/web-policy.js (search queries).

// Shapes that are almost always credentials. This is an accident guard: it stops an agent from
// pasting a token into a chat message by mistake. It is not a data-loss-prevention boundary.
const SECRET_PATTERNS = [
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/, "Telegram bot token"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "private key"],
  [/\bops_[A-Za-z0-9_-]{20,}/, "1Password service-account token"],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "API key"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, "JSON web token"],
  [/\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{8,}/i, "credential assignment"],
];
const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

// secretKind TEXT: the name of the first secret shape found, or null.
export function secretKind(text) {
  const s = String(text ?? "");
  for (const [re, name] of SECRET_PATTERNS) if (re.test(s)) return name;
  // Long mixed-case random-looking runs, outside URLs (URL paths are often long and mixed-case;
  // tokens in URLs are still caught by the specific shapes above). A commit SHA is lowercase hex.
  for (const run of s.replace(URL_RE, " ").match(/[A-Za-z0-9_+/=-]{40,}/g) ?? []) {
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run)) return "high-entropy string";
  }
  return null;
}

