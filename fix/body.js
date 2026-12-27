// Pull-request and comment bodies for the GitHub Action, within GitHub's
// limit of 65536 characters per body (a longer one is refused and the step
// fails). A patch is included whole or not at all: a cut-off patch does not
// apply. What does not fit is in the wrkr-fix workflow artifact.
//   node fix/body.js pr <wrkr-fix dir>       FIXES.md, shortened if needed
//   node fix/body.js comment <wrkr-fix dir>  FIXES.md + proven patch + suggested edits
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOwn } from '../engine/project.js';

export const GITHUB_BODY_LIMIT = 65536;
const len = (s) => [...s].length;

// Cut text at a line boundary so that it, plus the note, fits in `budget`.
function shorten(text, budget, note) {
  if (len(text) <= budget) return text;
  const room = budget - len(note);
  let out = '';
  for (const line of text.split('\n')) {
    if (len(out) + len(line) + 1 > room) break;
    out += `${line}\n`;
  }
  return out + note;
}

const fence = (summary, diff) => `\n<details><summary>${summary}</summary>\n\n\`\`\`diff\n${diff.replace(/\n$/, '')}\n\`\`\`\n</details>\n`;

export function prBody(fixesMd, limit = GITHUB_BODY_LIMIT) {
  return shorten(fixesMd, limit, '\n… shortened to fit a GitHub pull-request body; the full FIXES.md is in the `wrkr-fix` workflow artifact.\n');
}

export function commentBody({ fixesMd, patch = '', suggestions = '' }, limit = GITHUB_BODY_LIMIT) {
  const proven = patch.trim() ? fence('Proven fixes as a patch (<code>git apply</code>)', patch) : '';
  const suggested = suggestions.trim() ? fence('Suggested edits (not applied, need review)', suggestions) : '';
  const missing = (what, file) => `\n${what} too long for a comment: \`${file}\` in the \`wrkr-fix\` workflow artifact.\n`;
  // The proven patch matters most, then the explanation, then suggestions.
  const patchPart = !proven ? '' : len(proven) <= limit / 2 ? proven : missing('The proven patch is', 'fixes.patch');
  const sugNote = suggested ? missing('The suggested edits are', 'suggestions.patch') : '';
  let rest = limit - len(patchPart) - len(sugNote);
  const md = shorten(fixesMd, rest, '\n… shortened to fit a GitHub comment; the full FIXES.md is in the `wrkr-fix` workflow artifact.\n');
  rest -= len(md);
  const sugPart = !suggested ? '' : len(suggested) <= rest + len(sugNote) ? suggested : sugNote;
  return md + patchPart + sugPart;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [mode, dir] = process.argv.slice(2);
  const read = (f) => (existsSync(join(dir, f)) ? readOwn(process.cwd(), join(dir, f)) : '');
  if (mode === 'pr') process.stdout.write(prBody(read('FIXES.md')));
  else if (mode === 'comment') process.stdout.write(commentBody({ fixesMd: read('FIXES.md'), patch: read('fixes.patch'), suggestions: read('suggestions.patch') }));
  else { console.error('usage: node fix/body.js pr|comment <wrkr-fix dir>'); process.exit(2); }
}
