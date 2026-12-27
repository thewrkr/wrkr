// How this repository already does things, read once per run: its component
// library, its i18n function and locale files, how it writes aria-label, its
// colour tokens, a visually-hidden class. Deterministic (sorted, bounded), so
// the text is byte-identical run to run and stays in the prompt cache.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { filesForAI, projectFile, readProject } from '../../engine/project.js';

const LIBS = ['@mui/material', '@material-ui/core', 'react-admin', 'antd', '@chakra-ui/react', '@mantine/core', 'react-bootstrap', 'bootstrap', 'vuetify', 'element-plus', 'quasar', '@angular/material', 'primeng', 'primevue', 'svelte-material-ui', 'flowbite', '@headlessui/react', '@radix-ui/react-dialog', 'tailwindcss', 'styled-components', '@emotion/react', '@fortawesome/fontawesome-svg-core', 'react-icons', 'lucide-react'];

const I18N = [
  { name: 'react-i18next / i18next', fn: 't', re: /(?<![\w.$])t\(\s*['"`][\w.:-]+['"`]/g, dep: /i18next/ },
  { name: 'vue-i18n', fn: '$t', re: /\$t\(\s*['"`][\w.:-]+['"`]/g, dep: /vue-i18n/ },
  { name: 'svelte-i18n', fn: '$_', re: /\$_\(\s*['"`][\w.:-]+['"`]/g, dep: /svelte-i18n/ },
  { name: 'ngx-translate', fn: '| translate', re: /['"][\w.:-]+['"]\s*\|\s*translate/g, dep: /@ngx-translate/ },
  { name: 'Angular $localize', fn: '$localize / i18n attribute', re: /\$localize`|\si18n(-[\w-]+)?=/g, dep: /@angular\/localize/ },
  { name: 'react-intl', fn: 'intl.formatMessage / <FormattedMessage>', re: /formatMessage\(|<FormattedMessage\b/g, dep: /react-intl/ },
  { name: 'lingui', fn: 't`…` / <Trans>', re: /\bt`|<Trans\b/g, dep: /@lingui/ },
];

function walkJson(root, dir, out, depth = 0, forAI = filesForAI(root)) {
  if (depth > 5 || out.length > 20) return;
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names.sort()) {
    if (/^(node_modules|\.git|dist|build|out|coverage|\.wrkr|wrkr-fix)$/.test(n)) continue;
    const p = join(dir, n);
    if (!projectFile(root, p)) continue;
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walkJson(root, p, out, depth + 1, forAI);
    else if (/\.(json|ya?ml)$/.test(n) && /(locale|i18n|lang|translation|messages)/i.test(relative(root, p)) && forAI.file(p)) out.push(relative(root, p).replace(/\\/g, '/'));
  }
}

export function conventions(root, ctx) {
  const pkg = existsSync(join(root, 'package.json')) ? JSON.parse(readProject(root, 'package.json')) : {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const libraries = LIBS.filter((l) => deps[l]);
  const files = ctx.index.files;
  const all = files.map((f) => f.text).join('\n') + ctx.index.scriptStyles.map((f) => f.text).join('\n');

  let i18n = null;
  for (const c of I18N) {
    const uses = (all.match(c.re) ?? []).length;
    if ((uses >= 3 || (uses && Object.keys(deps).some((d) => c.dep.test(d)))) && (!i18n || uses > i18n.uses)) i18n = { name: c.name, fn: c.fn, uses, examples: [] };
  }
  if (i18n) {
    const c = I18N.find((x) => x.name === i18n.name);
    for (const f of files) for (const line of f.text.split('\n')) {
      if (i18n.examples.length >= 4) break;
      c.re.lastIndex = 0;
      if (c.re.test(line) && line.trim().length < 160) i18n.examples.push(`${f.rel}: ${line.trim()}`);
    }
    const locales = [];
    walkJson(root, root, locales);
    i18n.localeFiles = locales.slice(0, 6);
  }

  const ariaLabels = [];
  for (const f of files) for (const m of f.text.matchAll(/<[\w.-]+[^<>]*?\saria-label=(?:"[^"]*"|\{[^}]*\})[^<>]*?\/?>/g)) {
    if (ariaLabels.length >= 5) break;
    if (m[0].length < 180) ariaLabels.push(`${f.rel}: ${m[0].replace(/\s+/g, ' ')}`);
  }

  const tokens = [...ctx.tokens().entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 40).map(([name, list]) => `${name}: ${list[0].original}`);
  const srOnly = /\.(sr-only|visually-hidden|visuallyhidden|screen-reader-text|a11y-hidden)\b/.exec(ctx.sheets.map((s) => s.text ?? '').join('\n') + all)?.[1] ?? (libraries.includes('@mui/material') ? 'MUI visuallyHidden' : null);

  return { libraries, i18n, ariaLabels, tokens, srOnly, frameworks: [...new Set(files.map((f) => f.kind))].sort() };
}

export function conventionsText(c) {
  const L = [];
  L.push(`Frameworks (file kinds): ${c.frameworks.join(', ') || 'unknown'}`);
  L.push(`Component and style libraries: ${c.libraries.join(', ') || 'none detected'}`);
  if (c.i18n) {
    L.push(`i18n: ${c.i18n.name}, function ${c.i18n.fn}, ${c.i18n.uses} uses. Every new user-facing string (aria-label, alt, label text) must go through it.`);
    for (const e of c.i18n.examples) L.push(`  e.g. ${e}`);
    if (c.i18n.localeFiles.length) L.push(`  locale files: ${c.i18n.localeFiles.join(', ')}`);
  } else L.push('i18n: none detected; new strings are literal, in the language of the page.');
  if (c.ariaLabels.length) { L.push('How this repo writes aria-label:'); for (const a of c.ariaLabels) L.push(`  ${a}`); }
  if (c.tokens.length) L.push(`Colour tokens: ${c.tokens.join('; ')}`);
  L.push(`Visually-hidden helper: ${c.srOnly ?? 'none detected'}`);
  return L.join('\n');
}
