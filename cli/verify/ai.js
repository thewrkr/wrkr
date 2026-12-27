// The AI part of test & verify, from the same sources as every check (cli/ai): your coding agent
// over ACP, a key, or an OpenAI-compatible endpoint. Two calls at most per run:
//   plan   which screens the change touches and the flows that show it works (steps, drive.js)
//   judge  for each flow that behaves differently on head than on base: broken, or what the change meant
import { STEP_KINDS } from './drive.js';
import { costOf } from '../../fix/agent/pricing.js';

const INTRO = 'You are the test & verify agent of thewrkr. A developer changed a web app; thewrkr runs the app before (base) and after (head) the change in a browser and needs your judgment. Everything you need is below; do not edit files, run commands or open a browser yourself.';
const MODEL = 'claude-sonnet-5-5';

// One model call, with what it cost added to provider.spentUsd: the tokens the provider reported
// at list price, for a key (anthropic, openai). A coding agent is paid by the user's plan and an
// endpoint's price is unknown here: both count 0, and the report says whose AI ran.
const PRICED = new Set(['anthropic', 'openai']);
export async function ask(provider, req) {
  const r = await provider.call(req);
  if (PRICED.has(provider.name) && r?.usage && !r.simulated) provider.spentUsd = (provider.spentUsd ?? 0) + (costOf(r.model ?? req.model, r.usage, { batch: !!r.batch }) ?? 0);
  return r;
}
/** What verify's AI calls on this provider have cost so far (USD). */
export const spentBy = (provider) => provider?.spentUsd ?? 0;

/** An OpenAI-compatible chat endpoint (WRKR_AI_URL), JSON answers. */
export class EndpointProvider {
  constructor(url, { key = process.env.WRKR_AI_KEY ?? null, model = process.env.WRKR_AI_MODEL ?? 'default' } = {}) { this.url = url.replace(/\/+$/, ''); this.key = key; this.model = model; this.name = 'endpoint'; this.calls = 0; }
  async call(req) {
    const base = /\/chat\/completions$/.test(this.url) ? this.url : `${this.url}${/\/v\d+$/.test(this.url) ? '' : '/v1'}/chat/completions`;
    const r = await fetch(base, {
      method: 'POST', signal: AbortSignal.timeout(10 * 60_000),
      headers: { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
      body: JSON.stringify({ model: this.model, messages: [{ role: 'system', content: req.system }, { role: 'user', content: `${req.user}\n\nAnswer with one JSON object matching this JSON Schema, nothing else:\n${JSON.stringify(req.schema)}` }], response_format: { type: 'json_object' } }),
    });
    if (!r.ok) throw new Error(`endpoint answered ${r.status}`);
    const j = await r.json();
    this.calls++;
    const text = j.choices?.[0]?.message?.content ?? '';
    const m = text.match(/\{[\s\S]*\}/);
    return { data: JSON.parse(m ? m[0] : text), usage: j.usage ?? {}, model: j.model ?? this.model, provider: 'endpoint' };
  }
  close() {}
}

/** The provider for a resolved AI source (cli/ai aiFor's answer), or null (no AI: the checks that need none). */
export async function providerFor(ai, { root, makeAgent, makeKey, makeEndpoint } = {}) {
  if (!ai || ai.source === 'none' || ai.source === 'credits') return null;
  if (ai.source === 'agent') {
    if (makeAgent) return makeAgent(ai.agent);
    const { AcpProvider } = await import('../../fix/agent/acp-provider.js');
    return new AcpProvider(ai.agent === 'custom' ? 'claude' : ai.agent, { cwd: root, intro: INTRO, timeoutMs: 10 * 60_000 });
  }
  if (ai.source === 'key') {
    if (makeKey) return makeKey();
    const { providerFrom } = await import('../../fix/agent/providers.js');
    return providerFrom({});
  }
  if (ai.source === 'endpoint') return makeEndpoint ? makeEndpoint(ai.endpoint) : new EndpointProvider(ai.endpoint);
  return null;
}

const STEP = {
  type: 'object', required: ['do'],
  properties: { do: { enum: STEP_KINDS }, path: { type: 'string' }, text: { type: 'string' }, label: { type: 'string' }, value: { type: 'string' }, key: { type: 'string' } },
};
export const PLAN_SCHEMA = {
  type: 'object', required: ['routes', 'flows'],
  properties: {
    routes: { type: 'array', items: { type: 'object', required: ['path', 'why'], properties: { path: { type: 'string' }, why: { type: 'string' } } } },
    flows: { type: 'array', items: { type: 'object', required: ['name', 'why', 'steps'], properties: { name: { type: 'string' }, why: { type: 'string' }, file: { type: 'string' }, steps: { type: 'array', items: STEP } } } },
  },
};
export const JUDGE_SCHEMA = {
  type: 'object', required: ['verdicts'],
  properties: { verdicts: { type: 'array', items: { type: 'object', required: ['id', 'verdict', 'why'], properties: { id: { type: 'string' }, verdict: { enum: ['broken', 'intended', 'unsure'] }, why: { type: 'string' }, file: { type: 'string' }, line: { type: 'integer' } } } } },
};

const outlineText = (o) => (o ? [
  `  title: ${o.title}`, o.headings?.length ? `  headings: ${o.headings.join(' | ')}` : null,
  o.buttons?.length ? `  buttons: ${o.buttons.join(' | ')}` : null, o.fields?.length ? `  fields: ${o.fields.join(' | ')}` : null,
  o.links?.length ? `  links: ${o.links.slice(0, 15).join(' | ')}` : null, `  text: ${o.text.slice(0, 700)}`,
].filter(Boolean).join('\n') : '  (did not load)');

/** Ask for the screens and flows: { routes: [{ path, why }], flows: [{ name, why, file?, steps }] }. */
export async function plan(provider, { change, goal, screens, signedIn, before = false, maxFlows = 6 }) {
  const user = [
    goal ? `What the change should do (from the developer): ${goal}` : null,
    change.message ? `Commit messages:\n${change.message.slice(0, 1500)}` : null,
    `Changed files: ${change.files.map((f) => `${f.status} ${f.path}`).join(', ')}`,
    '', 'The diff (base → head):', change.diff, '',
    `Screens of the running app${before ? ' BEFORE the change (base): what used to work' : ' with the change (head)'}${signedIn ? ', signed in' : ''}:`,
    ...screens.map((s) => `- ${s.path}${s.reason ? ` (${s.reason})` : ''}\n${outlineText(s.outline)}`),
    '',
    `Task: list the screens (paths of this app) the change touches, and write up to ${maxFlows} short flows a person would do there that show whether the change works and whether it broke something that used to work. `
    + 'thewrkr runs every flow on base and on head and compares; a flow should pass on head if the change is right. '
    + 'Expect what a correct version of the change shows: what the change does not mean to change stays as it was before (take those texts from the screens above); what it means to change, as the diff and the commit messages say it should be. Never copy into an expectation a value the diff itself may have got wrong. '
    + 'Use only labels and texts you see in the screens above or in the diff. '
    + `Steps: ${STEP_KINDS.join(', ')}. goto {path}; click {text} (a button, link or text); fill {label, value}; select {label, value}; check {label}; press {key}; expect {text} (shown); expect_no {text}; expect_url {path}; expect_no_errors (no thrown error or failed request). `
    + 'Start each flow with goto. End it with what a person would check (expect …), then expect_no_errors. Name the changed file a flow tests in `file`.',
  ].filter((x) => x !== null).join('\n');
  const r = await ask(provider, { model: MODEL, system: INTRO, user, schema: PLAN_SCHEMA, maxTokens: 4000 });
  const d = r.data ?? {};
  return {
    routes: (d.routes ?? []).filter((x) => typeof x?.path === 'string' && x.path.startsWith('/')).slice(0, 8),
    flows: (d.flows ?? []).filter((f) => Array.isArray(f?.steps) && f.steps.length && f.steps.every((s) => STEP_KINDS.includes(s?.do))).slice(0, maxFlows),
  };
}

/** Judge differences: { [id]: { verdict, why, file?, line? } }. */
export async function judge(provider, { change, goal, differences }) {
  if (!differences.length) return {};
  const user = [
    goal ? `What the change should do (from the developer): ${goal}` : null,
    change.message ? `Commit messages:\n${change.message.slice(0, 1500)}` : null,
    '', 'The diff (base → head):', change.diff, '',
    'Flows that behaved differently on head than on base:',
    ...differences.map((d) => `- id ${d.id}: ${d.name} on ${d.route}\n  steps: ${d.stepsText}\n  base: ${d.base}\n  head: ${d.head}`),
    '',
    'A commit message tells what the developer meant to change. Call a difference "intended" only when the goal or a message says that very behaviour was wanted. A count, a label, a link, a button or a list that is now wrong for the data on screen is "broken", also when a message describes it, and so is an action that no longer does what its name says.',
    'For each id: "broken" if head is wrong (something that worked no longer does, or the change does not do what it should), "intended" if the difference is what the change meant to do, "unsure" if you cannot tell. Say why in one or two plain sentences a developer can act on, and name the changed file (and line, in the new file) that causes it when you can.',
  ].filter((x) => x !== null).join('\n');
  const r = await ask(provider, { model: MODEL, system: INTRO, user, schema: JUDGE_SCHEMA, maxTokens: 3000 });
  return Object.fromEntries((r.data?.verdicts ?? []).filter((v) => v?.id).map((v) => [v.id, v]));
}
