/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * JG Investment OS v1.6 - Levél sablonból (Gmail-piszkozat) böngészős E2E és akadálymentességi ellenőrzés (Playwright + axe-core).
 *
 * Saját `next start` szervert indít ideiglenes PGlite adatbázissal, Google-integráció NÉLKÜL (a Gmail-engedélykérés és a piszkozat
 * létrehozása itt nem futhat; azt a szerveroldali tesztek hamis Gmail-klienssel fedik le). Ellenőrzi: a CSP csak a Google Identity
 * Services útvonalait engedi pluszban; a gomb csak `crm.email.draft` joggal látszik; a modál a nyilvántartott címet ajánlja, jelzi,
 * hogy a Google-integráció nincs beállítva (a piszkozatgomb tiltott); az előnézet szkriptmentes, homokozott keretben jelenik meg a
 * megszólítással; 390 és 1440 px nézet, axe (WCAG 2.1 A/AA), konzolhiba nincs. Kizárólag fiktív ügyféladat.
 *
 * Futtatás: npm run build && node e2e/v1.6-email.e2e.cjs   (port: E2E_EMAIL_PORT, alapértelmezés 3502)
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { spawn, spawnSync } = require("child_process");

function loadPlaywright() {
  for (const p of ["playwright", process.env.PLAYWRIGHT_PATH, "/opt/node22/lib/node_modules/playwright"].filter(Boolean)) {
    try { return require(p); } catch { /* next */ }
  }
  throw new Error("Playwright nem található (PLAYWRIGHT_PATH beállítható).");
}
const { chromium } = loadPlaywright();
let axeSrc = null;
for (const p of [process.env.AXE_PATH, () => require.resolve("axe-core/axe.min.js")].filter(Boolean)) {
  try { axeSrc = fs.readFileSync(typeof p === "function" ? p() : p, "utf8"); break; } catch { /* next */ }
}

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.E2E_EMAIL_PORT || 3502);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(__dirname, "shots");
fs.mkdirSync(SHOTS, { recursive: true });
const WORK = fs.mkdtempSync(path.join(process.env.E2E_TMP || os.tmpdir(), "jg-e2e-email-"));
const DB_DIR = path.join(WORK, "pg");
// A feladó a jóváhagyott névjegy-regiszter egyik Google-fiókja - kizárólag az ideiglenes, helyi adatbázisban; levél nem megy ki.
const SENDER = { email: "info@jginvst.com", pw: "e2e-felado-12345", name: "E2E Feladó" };
const WORKER = { email: "munkatars@example.test", pw: "e2e-munkatars-67890", name: "Munkatárs Márk" };
const TZ = "Europe/Budapest";

const results = [];
let skipped = 0;
const log = (name, ok, extra = "") => { results.push({ name, ok: !!ok }); console.log(ok ? "PASS" : "FAIL", name, ok ? "" : extra); };
const skip = (name) => { skipped += 1; console.log("SKIPPED", name, "(axe-core nem érhető el)"); };

const baseEnv = { ...process.env, JG_ENV: "local", JG_PGLITE_DIR: DB_DIR, NODE_ENV: "production", JG_OPERATOR: "E2E Üzemeltető" };
delete baseEnv.JG_CUSTOMER_IMPORT_ENABLED;
function cli(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/db.ts", ...args], { cwd: ROOT, env: { ...baseEnv, ...extraEnv }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`db ${args.join(" ")} sikertelen: ${r.stderr}`);
  return r.stdout;
}
let server = null;
async function startServer(env) {
  const child = spawn(process.execPath, [path.join(ROOT, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(PORT), "-H", "127.0.0.1"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.exited = new Promise((res) => child.on("exit", res));
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${BASE}/api/status`, { signal: AbortSignal.timeout(2000) }); if (r.status === 200 || r.status === 503) return child; } catch { /* még nem fut */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill("SIGKILL");
  throw new Error(`A szerver nem indult el: ${out.slice(-500)}`);
}
async function stop(child) {
  child.kill("SIGTERM");
  await Promise.race([child.exited, new Promise((r) => setTimeout(r, 8000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

const ctxOpts = (viewport) => ({ viewport, timezoneId: TZ, acceptDownloads: true });
async function login(page, u) {
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.getByLabel("E-mail-cím").fill(u.email);
  await page.getByLabel("Jelszó").fill(u.pw);
  await page.getByRole("button", { name: "Belépés" }).click();
  await page.waitForSelector('[data-testid="current-user"]');
}
async function checkPage(page, label, tag) {
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  log(`[${label}] ${tag}: nincs vízszintes oldalgörgetés`, overflow <= 0, `overflow=${overflow}`);
  if (axeSrc) {
    await page.evaluate(axeSrc);
    const v = await page.evaluate(async () => (await axe.run({ runOnly: ["wcag2a", "wcag2aa", "wcag21aa"] })).violations.map((x) => `${x.id}(${x.nodes.length}):${x.nodes[0].target}`));
    log(`[${label}] ${tag}: axe (WCAG A/AA)`, v.length === 0, v.join("; "));
  } else skip(`[${label}] ${tag}: axe`);
  await page.screenshot({ path: path.join(SHOTS, `v16-${label}-${tag.replace(/[^a-z0-9]+/gi, "_")}.png`), fullPage: true });
}
/** CRM-művelet a böngésző munkamenetével (azonos eredet, mint a felületről). */
const op = (page, name, args) => page.evaluate(async ([n, a, id]) => {
  const r = await fetch("/api/crm/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: id, op: n, args: a }) });
  return r.json();
}, [name, args, randomUUID()]);

(async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-zygote"] } : {});
  const VIEWS = { mobil: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } };
  const errors = [];
  const watch = (page) => {
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push(String(e)));
  };
  try {
    cli(["migrate"]);
    for (const u of [SENDER, WORKER]) cli(["user:create", u.email, u.name], { JG_USER_PASSWORD: u.pw });
    cli(["permission:grant", SENDER.email, "crm.email.draft"]);
    server = await startServer(baseEnv);

    // ============ H: biztonsági fejlécek ============
    {
      const r = await fetch(`${BASE}/`);
      const csp = r.headers.get("content-security-policy") || "";
      const ext = [...csp.matchAll(/https:\/\/[^\s;]+/g)].map((m) => m[0]);
      log("H1: CSP - külső forrásként csak a Google-belépés és a Google Identity Services", ext.every((u) => u === "https://accounts.google.com" || u.startsWith("https://accounts.google.com/gsi/")) && /script-src[^;]*https:\/\/accounts\.google\.com\/gsi\/client/.test(csp) && /frame-ancestors 'none'/.test(csp), csp);
      log("H2: COOP same-origin-allow-popups (a Google-engedélyablakhoz)", r.headers.get("cross-origin-opener-policy") === "same-origin-allow-popups");
    }

    let customerId = "";
    // ============ W: jog nélkül nincs gomb ============
    {
      const ctx = await browser.newContext(ctxOpts(VIEWS.desktop));
      const page = await ctx.newPage();
      watch(page);
      await login(page, WORKER);
      const res = await op(page, "customer.create", { input: { type: "individual", acquisitionChannel: "egyeb", name: "Fiktív Levelező Lili", email: "lili@example.test" } });
      customerId = res.result.value.customer.id;
      await page.goto(`${BASE}/customers/${customerId}`, { waitUntil: "networkidle" });
      await page.getByRole("group", { name: "Gyorsműveletek" }).waitFor();
      log("W1: munkatárs (jog nélkül): nincs „Levél sablonból” gomb", (await page.getByRole("button", { name: "Levél sablonból" }).count()) === 0);
      const api = await page.evaluate(async (id) => (await fetch(`/api/email/context?customerId=${id}`)).status, customerId);
      log("W2: munkatárs: az e-mail API 403", api === 403, String(api));
      await ctx.close();
    }

    // ============ S: feladó - modál, előnézet ============
    for (const [label, view] of Object.entries(VIEWS)) {
      const ctx = await browser.newContext(ctxOpts(view));
      const page = await ctx.newPage();
      watch(page);
      await login(page, SENDER);
      await page.goto(`${BASE}/customers/${customerId}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Levél sablonból" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Címzett").waitFor();
      const recipient = await dialog.getByLabel("Címzett").inputValue();
      log(`[${label}] S1: a címzett a nyilvántartott cím`, recipient === "customer" && (await dialog.getByText("lili@example.test").count()) > 0);
      log(`[${label}] S2: a megszólítás az ügyfél neve, a tárgy a sablon alapértelmezése`, (await dialog.getByLabel("Megszólítás neve").inputValue()) === "Fiktív Levelező Lili" && /JG Investment Plus Kft\./.test(await dialog.getByLabel("Tárgy").inputValue()));
      log(`[${label}] S3: Google-integráció nélkül jelzi az okát, a piszkozatgomb tiltott`, (await dialog.getByText(/Google-integráció nincs beállítva/).count()) > 0 && (await dialog.getByRole("button", { name: "Piszkozat létrehozása a Gmailben" }).isDisabled()));
      await dialog.getByLabel("Megszólítás neve").fill("Lili");
      await dialog.getByRole("button", { name: "Előnézet" }).click();
      const frame = dialog.locator('iframe[title="A levél előnézete"]');
      await frame.waitFor();
      log(`[${label}] S4: az előnézet szkriptmentes, homokozott keretben`, (await frame.getAttribute("sandbox")) === "");
      const text = await frame.contentFrame().locator("body").innerText();
      log(`[${label}] S5: az előnézetben a megszólítás és a névjegy`, /Lili/.test(text) && /info@jginvst\.hu/.test(text), text.slice(0, 200));
      await checkPage(page, label, "level_modal");
      await ctx.close();
    }

    log("nincs kezeletlen böngészőoldali konzolhiba (CSP-sértés sem)", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally {
    if (server) await stop(server).catch(() => {});
    await browser.close();
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} sikeres${skipped ? `, ${skipped} kihagyva (axe-core nem elérhető)` : ""}`);
  if (failed.length) {
    console.log("Sikertelen:\n" + failed.map((f) => " - " + f.name).join("\n"));
    process.exit(1);
  }
})().catch((e) => {
  console.error("E2E futtatási hiba:", e);
  process.exit(1);
});
