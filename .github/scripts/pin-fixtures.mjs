// Fixtures for the pinned-actions check, shared by its self-test and the node:test suite.
// Each text fixture is { name, text, kind?, code? }: `pass` must produce no problems, `fail` at least
// one (with `code`, when given, among them). Contents are whole files, not lines.
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const DIGEST = "a".repeat(64);

const step = (line) => `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${line}\n`;
const job = (line) => `on: push\njobs:\n  a:\n${line}\n`;
const action = (body) => `name: x\nruns:\n${body}\n`;

export const pass = [
  // every legitimate shape used in this repository and in templates/product-repo
  { name: "step uses with version comment", text: step(`      - uses: actions/checkout@${SHA} # v1`) },
  { name: "double-quoted key", text: step(`      - "uses": actions/checkout@${SHA}`) },
  { name: "single-quoted key", text: step(`      - 'uses': actions/checkout@${SHA}`) },
  { name: "space before colon", text: step(`      - uses : actions/checkout@${SHA}`) },
  { name: "extra spaces", text: step(`      -   uses:    actions/checkout@${SHA}   `) },
  { name: "double-quoted value", text: step(`      - uses: "actions/checkout@${SHA}"`) },
  { name: "single-quoted value", text: step(`      - uses: 'actions/checkout@${SHA}' # c`) },
  { name: "action with a path", text: step(`      - uses: github/codeql-action/init@${SHA} # v4`) },
  { name: "step with name and with", text: step(`      - name: Set up\n        uses: actions/setup-node@${SHA}\n        with:\n          node-version: "24"`) },
  { name: "reusable workflow", text: job(`    uses: org/repo/.github/workflows/w.yml@${SHA}`) },
  { name: "quoted reusable workflow key", text: job(`    "uses": org/repo/.github/workflows/w.yml@${SHA}`) },
  { name: "template-style caller", text: job(`    permissions:\n      contents: read\n    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@${SHA} # v1.2.3\n    with:\n      install-command: npm ci`) },
  { name: "flow mapping step", text: step(`      - {uses: actions/checkout@${SHA}}`) },
  { name: "flow mapping with name", text: step(`      - {name: x, uses: actions/checkout@${SHA}}`) },
  { name: "flow sequence of steps, pinned", text: job(`    runs-on: x\n    steps: [{uses: actions/checkout@${SHA}}]`) },
  { name: "docker digest", text: step(`      - uses: docker://alpine@sha256:${DIGEST}`) },
  { name: "docker tag and digest", text: step(`      - uses: docker://ghcr.io/o/i:3@sha256:${DIGEST}`) },
  { name: "uses: inside quoted run text", text: step(`      - run: "echo uses: not a key"`) },
  { name: "uses: inside a block scalar", text: step(`      - run: |\n          uses: not a key\n          - uses: actions/checkout@v4\n      - uses: actions/checkout@${SHA}`) },
  { name: "name mentioning uses", text: step(`      - name: 'reusing uses: here'`) },
  { name: "anchor and alias as values", text: `x: &ref actions/checkout@${SHA}\n` + step(`      - uses: *ref`).replace("on: push\n", "on: push\n") },
  { name: "alias as key resolving to uses", text: `k: &u uses\n` + step(`      - *u : actions/checkout@${SHA}`) },
  { name: "merge key with pinned uses", text: step(`      - &b {uses: actions/checkout@${SHA}}\n      - <<: *b\n        name: x`) },
  { name: "explicit key", text: step(`      - ? uses\n        : actions/checkout@${SHA}`) },
  { name: "tagged str key", text: step(`      - !!str uses: actions/checkout@${SHA}`) },
  { name: "UTF-8 BOM", text: "\uFEFF" + step(`      - uses: actions/checkout@${SHA}`) },
  { name: "CRLF line ends", text: step(`      - uses: actions/checkout@${SHA}`).replace(/\n/g, "\r\n") },
  { name: "job container pinned", text: job(`    runs-on: x\n    container: node@sha256:${DIGEST}\n    steps:\n      - run: true`) },
  { name: "job container map and service pinned", text: job(`    runs-on: x\n    container:\n      image: ghcr.io/o/i:1@sha256:${DIGEST}\n    services:\n      db:\n        image: postgres:16@sha256:${DIGEST}\n    steps:\n      - run: true`) },
  { name: "composite action", kind: "action", text: action(`  using: composite\n  steps:\n    - uses: actions/checkout@${SHA}\n    - run: echo hi\n      shell: bash`) },
  { name: "docker action from Dockerfile", kind: "action", text: action(`  using: docker\n  image: Dockerfile`) },
  { name: "docker action from digest", kind: "action", text: action(`  using: docker\n  image: docker://alpine@sha256:${DIGEST}`) },
  { name: "node action", kind: "action", text: action(`  using: node24\n  main: index.js`) },
  { name: "empty file", text: "" },
  // a single-quoted backslash is literal text, so this key is not `uses` (GitHub rejects it as unknown)
  { name: "single-quoted backslash key is literal", text: step(`      - 'u\\u0073es': actions/checkout@v4`) },
];

export const fail = [
  // tags, branches and malformed SHAs
  { name: "tag", text: step(`      - uses: actions/checkout@v4`), code: "unpinned" },
  { name: "tag, quoted key", text: step(`      - "uses": actions/checkout@v4`), code: "unpinned" },
  { name: "tag, single-quoted key", text: step(`      - 'uses': actions/checkout@v4`), code: "unpinned" },
  { name: "branch", text: step(`      -   uses:    actions/checkout@main   `), code: "unpinned" },
  { name: "tag, quoted value", text: step(`      - uses: "actions/checkout@v4"`), code: "unpinned" },
  { name: "SHA only in comment", text: step(`      - uses: 'actions/checkout@v4' # ${SHA}`), code: "unpinned" },
  { name: "short SHA", text: step(`      - uses: actions/checkout@${SHA.slice(0, 39)}`), code: "unpinned" },
  { name: "7-character SHA", text: step(`      - uses: actions/checkout@${SHA.slice(0, 7)}`), code: "unpinned" },
  { name: "41 characters", text: step(`      - uses: actions/checkout@${SHA}0`), code: "unpinned" },
  { name: "uppercase SHA", text: step(`      - uses: actions/checkout@${SHA.toUpperCase()}`), code: "unpinned" },
  { name: "no ref", text: step(`      - uses: actions/checkout`), code: "unpinned" },
  { name: "empty uses", text: step(`      - uses:`), code: "unpinned" },
  { name: "uses is a mapping", text: step(`      - uses: {a: b}`), code: "unpinned" },
  { name: "uses is a number", text: step(`      - uses: 12`), code: "unpinned" },
  { name: "block scalar value", text: step(`      - uses: |\n          actions/checkout@${SHA}`), code: "unpinned" },
  { name: "dot segment in path", text: step(`      - uses: o/r/../x@${SHA}`), code: "unpinned" },
  { name: "reusable workflow on branch", text: job(`    uses: org/repo/.github/workflows/w.yml@main`), code: "unpinned" },
  { name: "reusable workflow quoted key, tag", text: job(`    "uses" : org/repo/.github/workflows/w.yml@v1`), code: "unpinned" },
  { name: "flow mapping tag", text: step(`      - {uses: actions/checkout@v4}`), code: "unpinned" },
  { name: "flow mapping with name, tag", text: step(`      - {name: x, uses: actions/checkout@v4}`), code: "unpinned" },
  { name: "unrendered template placeholder", text: job(`    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@__STUDIO_SHA__ # v1.2.3`), code: "unpinned" },
  { name: "tag with SHA comment", text: job(`    uses: OneBitForward/studio/.github/workflows/reusable-quality.yml@v1 # ${SHA}`), code: "unpinned" },
  { name: "expression in uses", text: step("      - uses: ${{ matrix.action }}"), code: "unpinned" },
  { name: "expression in ref", text: step("      - uses: actions/checkout@${{ env.SHA }}"), code: "unpinned" },
  // docker
  { name: "docker tag", text: step(`      - uses: docker://alpine:3`), code: "unpinned" },
  { name: "docker short digest", text: step(`      - uses: docker://alpine@sha256:abc`), code: "unpinned" },
  { name: "docker at job level", text: job(`    uses: docker://alpine@sha256:${DIGEST}`), code: "unpinned" },
  { name: "docker action image tag", kind: "action", text: action(`  using: docker\n  image: docker://alpine:3`), code: "unpinned" },
  { name: "docker action image not text", kind: "action", text: action(`  using: docker\n  image: [docker://alpine]`), code: "unpinned" },
  { name: "job container tag", text: job(`    runs-on: x\n    container: node:20\n    steps:\n      - run: true`), code: "unpinned" },
  { name: "job container map tag", text: job(`    runs-on: x\n    container:\n      image: node:20`), code: "unpinned" },
  { name: "service tag", text: job(`    runs-on: x\n    services:\n      db:\n        image: postgres:16`), code: "unpinned" },
  { name: "service image expression", text: job("    runs-on: x\n    services:\n      db:\n        image: ${{ matrix.db }}"), code: "unpinned" },
  { name: "service image not text", text: job(`    runs-on: x\n    services:\n      db:\n        image: {a: b}`), code: "unpinned" },
  // YAML features a line-based check misread
  { name: "alias key hiding uses", text: `k: &u uses\n` + step(`      - *u : actions/checkout@v4`), code: "unpinned" },
  { name: "alias value unpinned", text: `x: &ref actions/checkout@main\n` + step(`      - uses: *ref`), code: "unpinned" },
  { name: "anchored step reused", text: step(`      - &s {uses: actions/checkout@v4}\n      - *s`), code: "unpinned" },
  { name: "explicit key", text: step(`      - ? uses\n        : actions/checkout@v4`), code: "unpinned" },
  { name: "explicit key without value", text: step(`      ? uses`) },
  { name: "hex-escaped key", text: step(`      - "u\\x73es": actions/checkout@v4`), code: "unpinned" },
  { name: "unicode-escaped key", text: step(`      - "u\\u0073es": actions/checkout@v4`), code: "unpinned" },
  { name: "capitalised key", text: step(`      - Uses: actions/checkout@v4`), code: "unexpected-uses" },
  { name: "padded key", text: step(`      - "uses ": actions/checkout@${SHA}`), code: "unexpected-uses" },
  { name: "flow sequence", text: job(`    runs-on: x\n    steps: [uses: actions/checkout@v4]`), code: "unpinned" },
  { name: "flow sequence inside a step list", text: step(`      - [uses: actions/checkout@v4]`), code: "unexpected-uses" },
  { name: "merge key", text: `base: &b {uses: actions/checkout@main}\n` + step(`      - <<: *b`), code: "unpinned" },
  { name: "merge key list", text: `a: &a {name: x}\nb: &b {uses: actions/checkout@main}\n` + step(`      - <<: [*a, *b]`), code: "unpinned" },
  { name: "merge key of a scalar", text: step(`      - <<: x`), code: "bad-merge" },
  { name: "merged job", text: `j: &j {runs-on: x, steps: [{uses: actions/checkout@v4}]}\non: push\njobs:\n  a:\n    <<: *j\n`, code: "unpinned" },
  { name: "tagged str key, tag", text: step(`      - !!str uses: actions/checkout@v4`), code: "unpinned" },
  { name: "custom tag", text: step(`      - !x uses: actions/checkout@${SHA}`), code: "parse-error" },
  { name: "binary key", text: step(`      - !!binary dXNlcw==: actions/checkout@v4`), code: "unclear-key" },
  { name: "collection key", text: step(`      - ? [uses]\n        : actions/checkout@v4`), code: "unclear-key" },
  { name: "duplicate key", text: step(`      - uses: actions/checkout@${SHA}\n        "u\\x73es": actions/checkout@v4`), code: "parse-error" },
  { name: "multi-document", text: step(`      - uses: actions/checkout@${SHA}`) + "---\n" + step(`      - uses: actions/checkout@v4`), code: "multi-document" },
  { name: "comment ending in : | hiding steps", text: job(`    runs-on: x\n    steps: # see: |\n      - uses: actions/checkout@v4`), code: "unpinned" },
  { name: "comment ending in : > before a step", text: step(`      - name: a # note: >\n        uses: actions/checkout@v4`), code: "unpinned" },
  { name: "alias cycle", text: `a: &a [*a]\n`, code: "alias-cycle" },
  { name: "top level not a mapping", text: `- uses: actions/checkout@${SHA}\n`, code: "not-a-mapping" },
  // plain scalars cannot hold ": " on one line; YAML rejects these, and so does the scan
  { name: "unquoted uses: inside run text", text: step(`      - run: echo uses: not a key`), code: "parse-error" },
  // an anchor defined where GitHub does not read `uses` is itself a stray `uses`
  { name: "anchor outside the steps", text: `base: &b {uses: actions/checkout@${SHA}}\n` + step(`      - <<: *b`), code: "unexpected-uses" },
  // uses where GitHub does not read it
  { name: "uses at top level", text: `uses: actions/checkout@${SHA}\non: push\n`, code: "unexpected-uses" },
  { name: "uses under with", text: step(`      - run: x\n        with:\n          uses: actions/checkout@v4`), code: "unexpected-uses" },
  { name: "steps as a mapping", text: job(`    runs-on: x\n    steps:\n      uses: actions/checkout@v4`), code: "unexpected-uses" },
  { name: "jobs as a sequence", text: `on: push\njobs:\n  - uses: actions/checkout@v4\n`, code: "unexpected-uses" },
  { name: "capitalised Jobs", text: `on: push\nJobs:\n  a:\n    steps:\n      - uses: actions/checkout@${SHA}\n`, code: "unexpected-uses" },
  { name: "uses in action outside runs.steps", kind: "action", text: `name: x\nuses: actions/checkout@${SHA}\nruns:\n  using: composite\n  steps: []\n`, code: "unexpected-uses" },
  { name: "job-level uses in an action", kind: "action", text: action(`  using: composite\n  uses: actions/checkout@${SHA}`), code: "unexpected-uses" },
  { name: "composite action unpinned", kind: "action", text: action(`  using: composite\n  steps:\n    - uses: actions/checkout@v4`), code: "unpinned" },
  // unusual characters and encodings
  { name: "CR line break", text: step(`      - name: a\r        uses: actions/checkout@v4`), code: "unusual-character" },
  { name: "NEL line break", text: step(`      - name: a\u0085        uses: actions/checkout@v4`), code: "unusual-character" },
  { name: "LS line break", text: step(`      - name: a\u2028        uses: actions/checkout@v4`), code: "unusual-character" },
  { name: "PS line break", text: step(`      - name: a\u2029        uses: actions/checkout@v4`), code: "unusual-character" },
  { name: "NUL character", text: step(`      - uses: actions/checkout@${SHA}\0`), code: "nul-byte" },
  { name: "form feed", text: step(`      - uses: actions/checkout@${SHA}\f`), code: "unusual-character" },
  { name: "BOM in the middle", text: step(`      - uses: actions/checkout@${SHA}`) + "\uFEFF", code: "unusual-character" },
  { name: "parse error", text: step(`      - uses: [`), code: "parse-error" },
  { name: "local reference unresolved without a repository", text: step(`      - uses: ./x`), code: "local-unresolved" },
  { name: "local reference escaping", text: step(`      - uses: ./../x`), code: "unpinned" },
  { name: "local reference absolute", text: step(`      - uses: .//etc`), code: "unpinned" },
  { name: "local reference dot", text: step(`      - uses: ./`), code: "unpinned" },
  { name: "local workflow outside .github/workflows", text: job(`    uses: ./w.yml`), code: "unpinned" },
  { name: "local workflow nested", text: job(`    uses: ./.github/workflows/sub/w.yml`), code: "unpinned" },
];

// Byte-level fixtures (Buffers), all failing.
const body = Buffer.from(step(`      - uses: actions/checkout@${SHA}`));
const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body.toString(), "utf16le")]);
export const failBytes = [
  { name: "UTF-16 LE with BOM", bytes: utf16le, code: "nul-byte" },
  { name: "UTF-16 BE BOM, no NUL", bytes: Buffer.from([0xfe, 0xff, 0x41, 0x42]), code: "bad-encoding" },
  { name: "UTF-16 LE BOM, no NUL", bytes: Buffer.from([0xff, 0xfe, 0x41, 0x42]), code: "bad-encoding" },
  { name: "UTF-16 without BOM", bytes: Buffer.from(body.toString(), "utf16le"), code: "nul-byte" },
  { name: "UTF-32 BE", bytes: Buffer.from([0x00, 0x00, 0xfe, 0xff, 0, 0, 0, 0x61]), code: "nul-byte" },
  { name: "invalid UTF-8", bytes: Buffer.concat([body, Buffer.from([0xc3, 0x28])]), code: "bad-encoding" },
  { name: "NUL byte", bytes: Buffer.concat([body, Buffer.from([0])]), code: "nul-byte" },
  { name: "too large", bytes: Buffer.alloc(1024 * 1024 + 1, 0x20), code: "too-large" },
];
export const passBytes = [{ name: "UTF-8 BOM bytes", bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) }];
