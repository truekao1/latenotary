// Privacy checks store one-way hashes, not the private terms themselves.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const blocked = new Map([["85f5e10431f69bc2a14046a13aabaefc660103b6de7a84f75c4b96181d03f0b5", 5], ["4c39c1e9b03135dd0227f9d8b42d5772df01d194e2ba76413005fddde5af27c3", 7]]);
const lengths = [...new Set(blocked.values())];
const blockedEmail = "b94568f3324e87b5def235ccc6f047fce62564dd71f73f4a6909296551227036";
const digest = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const cache = new Map();

function isBlocked(part) {
  let hit = cache.get(part);
  if (hit === undefined) {
    hit = blocked.has(digest(part));
    if (cache.size > 200000) cache.clear();
    cache.set(part, hit);
  }
  return hit;
}

function decode(text) {
  let s = text;
  for (let i = 0; i < 2; i++) {
    s = s
      .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (m, x, d) => {
        const n = parseInt(x || d, x ? 16 : 10);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      })
      .replace(/&(?:apos|quot);/gi, "'")
      .replace(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (m, a, b, c) => {
        const n = parseInt(a || b || c, 16);
        return n <= 0x10ffff ? String.fromCodePoint(n) : m;
      })
      .replace(/(?:%[0-9a-f]{2})+/gi, (m) => {
        try { return decodeURIComponent(m); } catch { return m; }
      });
  }
  return s.normalize("NFKC").replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, "").toLowerCase();
}

export function containsPrivateData(text) {
  const s = decode(text);
  const normalized = s.replace(/(\p{L})['’](\p{L})/gu, "$1$2");
  for (const candidate of normalized === s ? [s] : [s, normalized]) {
    for (const m of candidate.matchAll(/\p{L}+/gu)) {
      const word = m[0];
      for (const len of lengths) {
        for (let i = 0; i + len <= word.length; i++) {
          if (isBlocked(word.slice(i, i + len))) return true;
        }
      }
    }
  }
  for (const m of s.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g)) {
    if (digest(m[0]) === blockedEmail) return true;
  }
  return false;
}

export function checkPrivacy(root, fail) {
  let count = 0;
  const seen = new Set();
  function check(file, label) {
    if (seen.has(file)) return;
    seen.add(file);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return;
    count++;
    const content = fs.readFileSync(file);
    const badPath = containsPrivateData(label);
    let bad = badPath || containsPrivateData(content.toString("utf8"));
    if (!bad && content.length >= 2 && ((content[0] === 0xff && content[1] === 0xfe) || (content[0] === 0xfe && content[1] === 0xff))) {
      const copy = Buffer.from(content.subarray(2));
      if (content[0] === 0xfe && copy.length % 2 === 0) copy.swap16();
      bad = containsPrivateData(copy.toString("utf16le"));
    }
    if (bad) fail(badPath ? "private data must not appear in a published file name" : label + ": private data must not appear in the repository or site");
  }
  function walk(dir, exclude = new Set()) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (exclude.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, exclude);
      else if (entry.isFile()) check(file, path.relative(root, file));
    }
  }

  let listed = null;
  if (fs.existsSync(path.join(root, ".git"))) {
    listed = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })
      .split("\0").filter(Boolean);
  }
  if (listed) {
    for (const rel of new Set(listed)) check(path.join(root, rel), rel);
  } else {
    walk(root, new Set([".git", "node_modules", "dist", ".cache"]));
  }

  // Check staged contents too, in case a working file differs from the index.
  if (listed) {
    const index = execFileSync("git", ["-C", root, "ls-files", "-z", "--stage"], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })
      .split("\0").filter(Boolean);
    const changed = new Set(execFileSync("git", ["-C", root, "diff", "--cached", "--name-only", "-z"], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })
      .split("\0").filter(Boolean));
    for (const entry of index) {
      const tab = entry.indexOf("\t");
      const [mode, oid] = entry.slice(0, tab).split(" ");
      const rel = entry.slice(tab + 1);
      if (!changed.has(rel) || mode === "160000") continue;
      const blob = execFileSync("git", ["-C", root, "cat-file", "blob", oid], { maxBuffer: 50 * 1024 * 1024 });
      if (containsPrivateData(rel) || containsPrivateData(blob.toString("utf8"))) {
        fail("staged contents contain private data that must not be published");
      }
    }
  }

  walk(path.join(root, "dist"));
  return count;
}
