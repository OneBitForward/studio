// Shared rules about the public npm registry, used by the harness's own dependency check
// (lib/harness-deps.js) and the product repository policy (lib/product-deps.js). No network access here:
// this module only builds and checks names, versions, hashes and URLs.

export const REGISTRY = "https://registry.npmjs.org/";
const REGISTRY_ORIGIN = "https://registry.npmjs.org";

// x.y.z only (what the harness allows for itself).
export const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;
// An exact semantic version, optionally with a prerelease tag (1.2.3, 1.2.3-rc.1). No ranges, no build
// metadata (the registry drops it), no leading "v" or "=", at most 256 characters (npm's own limit).
export const EXACT_VERSION = /^(?=.{1,256}$)(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})(?:-[0-9A-Za-z-]{1,64}(?:\.[0-9A-Za-z-]{1,64}){0,15})?$/;
// One sha512 Subresource Integrity value: 64 bytes are always 88 base64 characters ending in "==".
export const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

// One part of a package name. Letters may be upper case: some old packages (JSONStream) still have such
// names, and the registry addresses them as written. No leading dot or underscore, no "%", "/", "\", spaces
// or other URL syntax, so a validated name can be put into a URL path without encoding and can never be
// "." or "..".
const PART = /^[A-Za-z0-9-][A-Za-z0-9._-]*$/;

// isPackageName: an unscoped name ("left-pad") or a scoped one ("@scope/name"), at most 214 characters.
export function isPackageName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 214) return false;
  const parts = name.split("/");
  if (parts.length === 1) return PART.test(parts[0]) && parts[0].toLowerCase() !== "node_modules" && parts[0].toLowerCase() !== "favicon.ico";
  if (parts.length !== 2 || !parts[0].startsWith("@")) return false;
  return PART.test(parts[0].slice(1)) && PART.test(parts[1]);
}

// tarballUrl: the registry's canonical tarball URL for a package and version
// (scoped: https://registry.npmjs.org/@scope/name/-/name-1.2.3.tgz).
export function tarballUrl(name, version) {
  return `${REGISTRY}${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
}

// packumentUrl: the registry document for one package (its versions and publish times). Only validated
// names are accepted, the scope separator is encoded the way npm itself does (@scope%2Fname), and the result
// is checked to be exactly one path segment on the registry host. Throws on anything else.
export function packumentUrl(name) {
  if (!isPackageName(name)) throw new Error("not a valid package name");
  const path = name.split("/").join("%2F"); // a valid name has at most one "/", after the scope
  const url = new URL(`${REGISTRY}${path}`);
  if (url.origin !== REGISTRY_ORIGIN || url.pathname !== `/${path}` || url.search || url.hash || url.username || url.password) {
    throw new Error("package URL left the registry");
  }
  return url.href;
}
