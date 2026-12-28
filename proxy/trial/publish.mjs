// Publishes the shop behind the proxy for a blind trial of Lense: whoever develops Lense
// must not know what changes, so the changes are in trial.enc, encrypted, until it is over.
// They are put on a temporary copy of proxy/, which is deleted at the end; the trial starts
// at the next full hour and the shop goes back to normal by itself when it finishes.
// Only the Worker changes: GitHub Pages, and so Footprints, is not touched.
//
// Usage: node trial/publish.mjs             publish (asks for the password)
//        node trial/publish.mjs --dry-run   check the password and the build, publish nothing
//        node trial/publish.mjs --solution  print what was changed: only after the trial
import { spawnSync } from "node:child_process";
import { createDecipheriv, scryptSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const HOUR = 3600_000;
const MARGIN = 10 * 60_000; // time for the deployment to reach every location
const proxy = fileURLToPath(new URL("..", import.meta.url));

/** trial.enc: salt (16 bytes), iv (12), tag (16), then the AES-256-GCM text. → { files, solution } */
function open(password) {
  const sealed = readFileSync(new URL("trial.enc", import.meta.url));
  const [salt, iv, tag, text] = [sealed.subarray(0, 16), sealed.subarray(16, 28), sealed.subarray(28, 44), sealed.subarray(44)];
  const decipher = createDecipheriv("aes-256-gcm", scryptSync(password, salt, 32), iv).setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(text), decipher.final()]).toString());
}

async function askPassword() {
  if (process.env.TRIAL_PASSWORD) return process.env.TRIAL_PASSWORD;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question("Password: ");
  terminal.close();
  return answer.trim();
}

let trial;
try {
  trial = open(await askPassword());
} catch {
  console.error("Wrong password: nothing was published.");
  process.exit(1);
}

if (process.argv.includes("--solution")) {
  console.log(trial.solution);
  process.exit();
}

const dryRun = process.argv.includes("--dry-run");
const start = new Date(Math.ceil((Date.now() + MARGIN) / HOUR) * HOUR);
const copy = mkdtempSync(join(tmpdir(), "skyward-shop-"));
let status = 1;
try {
  // Same folders as in the repository: the Worker reads ../../site/products.mjs.
  cpSync(join(proxy, "src"), join(copy, "proxy/src"), { recursive: true });
  cpSync(join(proxy, "wrangler.jsonc"), join(copy, "proxy/wrangler.jsonc"));
  mkdirSync(join(copy, "site"));
  cpSync(join(proxy, "../site/products.mjs"), join(copy, "site/products.mjs"));
  symlinkSync(join(proxy, "node_modules"), join(copy, "proxy/node_modules"), "junction");
  for (const [path, text] of Object.entries(trial.files)) writeFileSync(join(copy, "proxy", path), text);
  const wrangler = [join(proxy, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--var", `TRIAL_START:${start.toISOString()}`];
  if (dryRun) wrangler.push("--dry-run");
  status = spawnSync(process.execPath, wrangler, { cwd: join(copy, "proxy"), stdio: "inherit" }).status ?? 1;
} finally {
  rmSync(copy, { recursive: true, force: true });
}
if (status) console.error("\nNot published: see the error above.");
else console.log(`\n${dryRun ? "Check passed, nothing published. It would start" : "Published. The trial starts"} at ${start.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (${start.toISOString()}).`);
process.exitCode = status;
