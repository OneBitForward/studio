// Shared test fixtures (no tests here).
// Secret-shaped fixtures are built at run time so no literal token shape is committed.
export const FAKE = {
  bot: `${"1".repeat(9)}:${"A".repeat(20)}b${"C".repeat(14)}`,
  key: `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`,
  op: `ops_${"x".repeat(30)}`,
  gh: `ghp_${"A1".repeat(15)}`,
  sk: `sk-${"ant-".repeat(2)}${"q".repeat(24)}`,
  aws: `AKIA${"Z".repeat(16)}`,
  jwt: `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(8)}`,
  pass: `password = ${"hunter2".repeat(2)}`,
  entropy: `${"aB3".repeat(15)}`,
};
