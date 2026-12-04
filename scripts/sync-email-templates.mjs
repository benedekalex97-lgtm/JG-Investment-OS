#!/usr/bin/env node
/**
 * v1.6: a JG Email System (külön repó: benedekalex97-lgtm/JG-Email-System) jóváhagyott levélsablonjainak átvétele a CRM-be.
 *
 *   node scripts/sync-email-templates.mjs <a JG-Email-System checkout könyvtára>
 *
 * Forrás: `app/lib/generated/email-data.mjs` (a sablon HTML- és szöveges változata a személyes névjegy helyőrzőivel, valamint a 8 CID
 * inline kép base64-ben). A sablon szövegét és képeit NEM itt kell módosítani: a jóváhagyott tartalom gazdája az Email System repó
 * (ott van a jóváhagyott szöveg, a vizuális QA és a képforrás). Ez a szkript csak bájtra azonos másolatot készít, a forrás commitjával.
 * Új sablonnál: ugyanígy generált fájl + bejegyzés a src/server/email/templates.ts regiszterébe.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const src = process.argv[2];
if (!src) {
  console.error("Használat: node scripts/sync-email-templates.mjs <JG-Email-System könyvtár>");
  process.exit(2);
}
const dir = resolve(src);
const data = await import(pathToFileURL(join(dir, "app/lib/generated/email-data.mjs")).href);
let commit = "ismeretlen";
try {
  commit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch { /* nem git-checkout */ }

const assets = Object.fromEntries(Object.entries(data.ASSETS).map(([cid, a]) => [cid, { filename: a.filename, mimeType: a.mimeType, base64: a.base64 }]));
const out = `/**
 * GENERÁLT FÁJL - kézzel ne szerkeszd. Forrás: JG-Email-System @ ${commit}, app/lib/generated/email-data.mjs
 * (újragenerálás: node scripts/sync-email-templates.mjs <JG-Email-System könyvtár>).
 * A JG bemutatkozó levél (v2) HTML- és szöveges sablonja a megszólítás ({{RECIPIENT_NAME}}) és a személyes névjegy ({{SIG_*}})
 * helyőrzőivel, valamint a levélbe ágyazott (CID) képek. A képek csak a levélben utaznak, sehol nincsenek kiszolgálva.
 */
export const SOURCE_COMMIT = ${JSON.stringify(commit)};
export const TEMPLATE_HTML: string = ${JSON.stringify(data.TEMPLATE_HTML)};
export const TEMPLATE_TEXT: string = ${JSON.stringify(data.TEMPLATE_TEXT)};
export const ASSETS: Readonly<Record<string, { filename: string; mimeType: string; base64: string }>> = Object.freeze(${JSON.stringify(assets)});
`;
const target = resolve(new URL("..", import.meta.url).pathname, "src/server/email/templates/jg-introduction-v2.generated.ts");
writeFileSync(target, out);
console.log(`Kész: ${target} (forrás: ${commit}, ${Object.keys(assets).length} kép)`);
