// Synthetic component QA, no server credentials or patient data.
// Run with `node scripts/qa-move-period-mobile.mjs`; install playwright locally
// or set PLAYWRIGHT_MODULE to an existing playwright/index.mjs path.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "vite";
import tailwindcss from "@tailwindcss/vite";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const root = path.resolve(import.meta.dirname, "..");
mkdirSync(path.join(root, "tmp"), { recursive: true });
const fixture = mkdtempSync(path.join(root, "tmp", "move-mobile-"));
writeFileSync(path.join(fixture, "index.html"), '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>');
writeFileSync(path.join(fixture, "main.tsx"), `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '${path.join(root, "client/src/index.css").replaceAll("\\", "/")}';
import { MoveVisitPeriodDialog } from '${path.join(root, "client/src/components/dashboard/MoveVisitPeriodDialog").replaceAll("\\", "/")}';
createRoot(document.getElementById('root')).render(<MoveVisitPeriodDialog patientId="synthetic" period={1} visits={[
 {id:'visit',authPeriod:1,dateOfService:'2026-04-05'},
 {id:'p2',authPeriod:2,dateOfService:null},{id:'p3',authPeriod:3,dateOfService:null}
]}/>);
`);
writeFileSync(path.join(fixture, "trpc.tsx"), `
import { useState } from 'react';
window.moves=[]; window.invalidations=0;
export const trpc={useUtils:()=>({invalidate:async()=>{window.invalidations++}}),
 claims:{getByPatientAndPeriod:{useQuery:()=>({data:[
 {id:'claim-a',dateOfService:'2026-04-05',cptCodes:'97110',chargeAmount:100,insuranceReimbursement:80,paymentReceived:80},
 {id:'claim-b',dateOfService:'2026-04-05',cptCodes:'97140',chargeAmount:50},
 {id:'other-date',dateOfService:'2026-01-05',cptCodes:'97001'}],isFetching:false,isError:false})}},
 visits:{moveToPeriod:{useMutation:(opts)=>{const [error,setError]=useState(null);return {error,isPending:false,mutate:async(input)=>{
  window.moves.push(input);if(window.conflict){const e={message:'This service date already exists in another period.'};setError(e);opts.onError(e)}else{await opts.onSuccess()}
 }}}}}};
`);
const server = await createServer({
  configFile: false, root: fixture, plugins: [tailwindcss()],
  esbuild: { jsx: "automatic" },
  resolve: { alias: [
    { find: "@/lib/trpc", replacement: path.join(fixture, "trpc.tsx") },
    { find: "@", replacement: path.join(root, "client/src") },
  ] },
  server: { host: "127.0.0.1", port: 0, fs: { allow: [root] } },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.setDefaultTimeout(60000);
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  await page.goto(server.resolvedUrls.local[0], { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByRole("button", { name: "Move to another period" }).click();
  const confirm = page.getByRole("button", { name: "Confirm move" });
  assert.equal(await confirm.isDisabled(), true);
  await page.getByLabel("Date of Service to move").selectOption("visit");
  await page.getByLabel("Destination period", { exact: true }).selectOption("3");
  await page.getByText("Linked claims (2)").waitFor();
  await page.getByText(/Posted reimbursement: 80/).waitFor();
  assert.equal(await page.getByText(/other-date/).count(), 0);
  const dialog = page.getByRole("dialog");
  const box = await dialog.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 391, "Dialog fits mobile width");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { window.conflict = true; });
  await confirm.click();
  await page.getByRole("alert").filter({ hasText: /already exists/ }).waitFor();
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await page.evaluate(() => window.invalidations), 0);
  await page.evaluate(() => { window.conflict = false; });
  await confirm.click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.moves[1]), {
    patientId: "synthetic", visitId: "visit", sourcePeriod: 1, destinationPeriod: 3,
    dateOfService: "2026-04-05", claimIds: ["claim-a", "claim-b"],
  });
  assert.equal(await page.evaluate(() => window.invalidations), 1);
  assert.deepEqual(errors, []);
  console.log("PASS mobile 390×844: confirmation, linked paid lines, conflict, retry, refresh, no overflow");
} finally {
  await browser?.close();
  await server.close();
  assert.ok(path.resolve(fixture).startsWith(path.join(root, "tmp") + path.sep));
  rmSync(fixture, { recursive: true, force: true });
}
