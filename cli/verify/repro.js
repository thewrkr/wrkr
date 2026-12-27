// Repro tests: every broken flow is written as a test you can rerun.
//   .wrkr/verify/<name>.json      the steps; `wrkr verify --repro <file> --url <app>` reruns them
//   .wrkr/verify/<name>.spec.ts   the same flow as a Playwright test for your own suite
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { writeProject } from '../../engine/project.js';

export const reproDir = (root) => join(root, '.wrkr', 'verify');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'flow';
const q = (s) => JSON.stringify(String(s ?? ''));

function spec(name, steps) {
  const loc = (st) => (st.css ? `page.locator(${q(st.css)}).first()` : `page.getByRole('button', { name: ${q(st.text ?? st.label)} }).or(page.getByRole('link', { name: ${q(st.text ?? st.label)} })).or(page.getByText(${q(st.text ?? st.label)})).first()`);
  const fieldLoc = (st) => (st.css ? `page.locator(${q(st.css)}).first()` : `page.getByLabel(${q(st.label)}).or(page.getByPlaceholder(${q(st.label)})).first()`);
  const lines = steps.map((st) => {
    switch (st.do) {
      case 'goto': return `  await page.goto(${q(st.path ?? '/')});`;
      case 'click': return `  await ${loc(st)}.click();`;
      case 'fill': return `  await ${fieldLoc(st)}.fill(${q(st.value)});`;
      case 'select': return `  await ${fieldLoc(st)}.selectOption({ label: ${q(st.value)} });`;
      case 'check': return `  await ${fieldLoc(st)}.check();`;
      case 'press': return `  await page.keyboard.press(${q(st.key ?? 'Enter')});`;
      case 'expect': return `  await expect(page.getByText(${q(st.text)}).first()).toBeVisible();`;
      case 'expect_no': return `  await expect(page.getByText(${q(st.text)}).first()).toBeHidden();`;
      case 'expect_url': return `  await expect(page).toHaveURL((u) => (u.pathname + u.search).startsWith(${q(st.path)}));`;
      case 'expect_no_errors': return '  expect(problems, problems.join(\'\\n\')).toEqual([]);';
      default: return `  // (unknown step ${q(st.do)})`;
    }
  });
  return [
    '// Written by `wrkr verify`: this flow worked on the base branch and broke on the change.',
    '// Run it with `npx playwright test` (baseURL: your app, e.g. use: { baseURL: \'http://localhost:3000\' }),',
    `// or without Playwright Test: wrkr verify --repro .wrkr/verify/${slug(name)}.json --url http://localhost:3000`,
    "import { test, expect } from '@playwright/test';",
    '',
    `test(${q(name)}, async ({ page }) => {`,
    '  const problems: string[] = [];',
    "  page.on('pageerror', (e) => problems.push(String(e.message)));",
    "  page.on('response', (r) => { if (r.status() >= 400 && new URL(r.url()).origin === new URL(page.url()).origin && !/favicon/.test(r.url())) problems.push(`${r.status()} ${r.url()}`); });",
    ...lines,
    '});',
    '',
  ].join('\n');
}

/** Write a flow's repro test; returns { file, spec, command } (paths relative to root). */
export function writeRepro(root, { id = null, name, route, steps, expected, why, signedIn = false }) {
  const dir = reproDir(root);
  const base = `${slug(name)}${id ? `-${String(id).slice(0, 6)}` : ''}`;
  const json = join(dir, `${base}.json`);
  const ts = join(dir, `${base}.spec.ts`);
  writeProject(root, json, JSON.stringify({ schema: 'wrkr.repro/v1', name, route, steps, expected, why, ...(signedIn ? { signedIn: true } : {}) }, null, 1));
  writeProject(root, ts, spec(name, steps));
  const rel = (p) => relative(root, p).replace(/\\/g, '/');
  return { file: rel(json), spec: rel(ts), command: `wrkr verify --repro ${rel(json)} --url <your app>` };
}

export function readRepro(file) {
  const r = JSON.parse(readFileSync(file, 'utf8'));
  if (r.schema !== 'wrkr.repro/v1' || !Array.isArray(r.steps)) throw new Error(`${file} is not a wrkr repro test`);
  return r;
}

export const _test = { spec, slug };
