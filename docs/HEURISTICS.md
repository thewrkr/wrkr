# Heuristics register

The wrkr's rule: a **fail** must rest on a specification (WCAG success criterion, ACT rule, HTML or
ECMAScript spec, W3C accname) or on a direct measurement in a real browser. Anything that rests on
keywords, name patterns or chosen numbers is a **heuristic**: it may only nominate **review**
candidates, until a measured method (decision layer, observation) replaces it or real-site precision
justifies it. Every heuristic in the code is listed here. Run-time budgets (timeouts, iteration caps)
are listed separately: they bound cost, they don't decide outcomes.

Measured precision comes from the real-website study (bench/realsites) and the independent
benchmarks (bench/independent); "not measured yet" means exactly that. The `bench/` harness and its
data live in the project's development repository and are not shipped in this package; the `bench/`
paths referenced below name where each method lives there.

## Checker heuristics (engine/)

| ID | Where | What | Produces | Measured precision | Replacement |
|---|---|---|---|---|---|
| H1 | dom-checks `link-purpose-unclear` | List of vague link texts ("click here", "read more", ...) | review | not measured yet | Decision layer question "is this link's purpose clear from its text and sentence?" (ACT 5effbb / aizyf1 labelled cases) |
| H2 | dom-checks `alt-is-filename`, `alt-is-generic` | Regex for file names; list of generic words | review | not measured yet | Decision layer "is this alt text descriptive?" (ACT qt1vmo-style cases), plus a vision model for image content |
| H3 | dom-checks `page-title-not-descriptive` | List of generic titles | review | not measured yet | Decision layer "is this title descriptive of the page?" (ACT c4a8a4 cases) |
| H4 | dom-checks `instructions-rely-on-senses` | Regex of colour / shape / position words | review | not measured yet | Decision layer question on the instruction text |
| H5 | dom-checks `autocomplete-missing` | Label word patterns to nominate personal-data fields | review | not measured yet | Decision layer "does this field ask for the user's own information, and which kind?" |
| H6 | render-checks `languageOfParts` | franc thresholds: winner margin 0.9, declared language below 0.75 | page-level fail (3.1.1), parts review | not measured yet | Calibrate the thresholds on labelled pages; for parts, decision layer |
| H7 | dom-checks `main-heading-misplaced` | More than half the text before the h1 | review | not measured yet | Remove, or decision layer on page structure |
| H8 | render-checks `layerFocus` | "A layer = newly shown, exposed (not aria-hidden/inert) floating (fixed/absolute) element containing focusables, or a newly shown dialog/menu/listbox"; passes when the next Tab reaches it | fail (2.4.3), gated by policy | v0.6.1: 0/15 (old definition, which counted hidden and pre-existing layers) | Measure on real sites; this is a definition we chose, not WCAG's |
| H9 | dom-checks `table-without-headers` | Chrome's data-vs-layout table classification (itself a heuristic inside Chrome) | fail only when exposed as data table | not measured yet | It is what assistive technology is told, which is what users get; keep, but layout tables stay review |
| ~~H10~~ | render-checks `contrastOnPixels` | (v0.7: removed. The halo rule read the text-shadow style; v0.7 measures per character as ACT afw4f7 defines it: shadow pixels are background pixels, and the best-case contrast counts them.) | – | – | done |
| H12 | render-checks `fieldBoundary` | "Tight wrapper" = an ancestor holding no other focusable except buttons/labels and no text outside them; a button whose box touches the field (gap <= 1 px, sub-pixel rounding) makes a search bar -> review | fail / review, gated by policy | v0.6.1 (old rule): 2/11 | Measure on real sites |
| H13 | render-checks `pointerOnlyControls` | Effects compared by shared tokens (any shared navigation URL, shown/hidden element or state attribute = same function); one click point per element (own box first, then its own content) | fail (2.1.1 / 4.1.2), gated by policy | not measured yet (rule rewritten in v0.7) | Measure; lenient matching can only hide failures, not invent them |
| H11 | dom-checks `target-too-small` `uaSized` | Size-related property list compared with a blank document | review when browser-sized | not measured yet | Keep (it applies the WCAG exception's wording); measure |

## Precision gate (engine/policy.json)

Measured precision, not the rule's author, decides whether a rule may say **fail**. The table is
generated from data by `node bench/realsites/policy.js` and applied at the end of `check()`: a fail
from a rule the table doesn't allow is reported as **review**, and keeps its raw verdict in the
finding's `claim` field (so a later study can measure the rule again).

- **Threshold**: the lower end of axe-core's 95% CI for its stratified real-site precision
  (bench/realsites/stats.json `totals.axe.ci[0]` = **0.541**, 50 pages, PROTOCOL.md "Statistics"). It
  is the lowest precision consistent with what axe achieves on the same pages; any other number would
  be a choice.
- **Measured rules** (at least one judged TP or FP on real sites): may fail iff the lower Wilson 95%
  bound of TP / (TP + FP) is at least the threshold. The wrkr's `axe/*` rules are measured by the axe
  sample (same axe-core version, same snapshots). A rule whose judged findings are all "can't tell"
  counts as not measured.
- **Rules with no real-site measurement**: review until measured, except a rule whose fail is a
  direct spec measurement already validated on the W3C ACT suite: it implements at least one ACT
  rule (declared mapping, bench/act/mappings.js), detects at least one failed case of that rule, and
  reports no fail on any passed or inapplicable ACT case sharing one of its success criteria
  (page-level count, the stricter one), measured on the verdicts before this gate (`claims` in
  bench/out/act-accessibility.json).
- **Certain basis** (since 2026-12-09, [bench/realsites/certain.js](../bench/realsites/certain.js)): a
  rule whose fail claim is a direct measurement of the condition of a W3C failure technique (or of a
  normative HTML/ARIA requirement), with no threshold or style heuristic in the fail branch, may fail
  while no pooled evidence holds a false alarm against it. The rule itself reports review for every
  case short of certain. Seven rules, each listed there with the condition it measures: F55 focus
  removed on focus; two link rules, a generic or symbol-only link name with no programmatically
  determined context at all (no other word in its whole landmark or section, its header cells or
  aria-describedby: F63/F84/F89, the contexts of H77-H81 and ARIA1); two alt rules, alt exactly a file
  name or a placeholder word (F30/F39); F16 an endless `<marquee>` that nothing stops; an `<li>` with a
  list marker outside any list. Fixture `bench/fixtures/wrkr-detection-3` holds each
  fail and its review near misses; `node bench/realsites/certain-check.mjs` lists every fail claim
  they make on the replayed real-site pages, for judging. A false alarm anywhere withdraws the rule
  (`node bench/realsites/policy-certain.mjs` or `policy.js --pooled`).
- A rule the table doesn't list (a new rule) is review.

With the v0.6.1 measurements (bench/realsites/RESULTS.md) and the ACT run of v0.6.3, 23 rules may
fail:

| Basis | Rules |
|---|---|
| Real sites, Wilson lower bound >= 0.541 | `wrkr/animated-gif-no-pause` (15/15, 80%), `axe/html-has-lang`, `axe/label-content-name-mismatch`, `axe/link-in-text-block`, `axe/link-name` (5/5 each, 57%) |
| ACT exception (no real-site fail to measure) | `axe/area-alt`, `aria-command-name`, `aria-input-field-name`, `aria-required-children`, `aria-required-parent`, `autocomplete-valid`, `avoid-inline-spacing`, `document-title`, `input-image-alt`, `meta-refresh`, `meta-viewport`, `nested-interactive`, `object-alt`, `role-img-alt`, `scrollable-region-focusable`, `svg-img-alt`, `td-headers-attr`, `valid-lang` |

Why the ACT exceptions are direct measurements: each tests a condition the spec states exactly, with
no judgement of meaning: an accessible name computed per accname is empty (area, aria-command,
aria-input-field, input-image, object, role-img, svg-img); ARIA's required owned elements / context
roles are absent (aria-required-children/parent); an `autocomplete` value is not a token of the HTML
autofill grammar; inline `!important` spacing overrides the 1.4.12 values; `<title>` is missing or
empty; `meta refresh` has a delay with a redirect/reload; `meta viewport` disables scaling; an
interactive element contains another; a scrollable region has no keyboard access (nothing focusable
in it, itself not focusable); `headers` points at cells outside the table; a `lang` value is not a
valid BCP 47 tag. Each detected the ACT failed cases it implements with 0 false alarms on 648
passed/inapplicable cases.

None of the wrkr's own rules qualifies for the exception: the ACT-mapped own rules are either measured on real
sites (keyboard-trap, focus-not-visible, contrast-on-pixels, all below the threshold), review-only
(same-name-different-target, link-purpose-unclear, text-resize-clipped), or detected no ACT failed
case (autoplay-audio). Everything else (focus-obscured 6/7 = 49%, target-too-small 4/12, the axe
rules with 4/4 or fewer judged, ...) is review until a measurement earns it a fail.

### v0.7 calibration (policy regenerated)

`node bench/realsites/policy.js --measure bench/realsites/stats.json,bench/realsites/stats-v07-calibration.json --act bench/act/act-wrkr-v0.7.json`
(bench/realsites/RESULTS-v0.7.md "Method"): 29 rules may fail. Added by v0.7's real-site
measurement: `wrkr/contrast-on-pixels` (15/15, Wilson 80%), `wrkr/target-too-small` (12/12, 76%),
`axe/aria-hidden-focus` (8/8), `axe/button-name` (5/5), `axe/color-contrast` (12/15, 55%),
`axe/image-alt` (13/13); `wrkr/animated-gif-no-pause` re-measured (14/14). Still review:
focus-obscured (4/11), field-boundary-contrast (4/6), reflow-horizontal-scroll (3/3: too few),
and every rule with no true positive in its calibration sample. The ACT exception list is the same 18
axe rules, recomputed on v0.7's raw verdicts (no own rule fails any passed/inapplicable ACT case).

### Pooled-evidence gate (current engine/policy.json)

`node bench/realsites/policy.js --pooled --act bench/act/act-wrkr-v0.7.json`. Same bar (Wilson
lower bound >= 0.541) on all labelled evidence of a rule's raw verdicts
(bench/realsites/evidence-pool.js): real-site judgments (v0.7 samples; for axe rules also v0.6.1's
axe sample), W3C ACT cases where the rule fires and implements the case's ACT rule (failed = TP,
passed/inapplicable = FP), and the independent benchmarks' documented elements (authors' failing
issue under its criterion = TP; an issue documented as advisory/AAA-only flagged under its criterion
= FP). Fixtures we wrote never count. The first gate's ACT exception still applies when nothing
contradicts it (no FP in any source). 34 rules may fail: 23 on pooled evidence, 11 by the ACT
exception (keyboard-trap, and axe area-alt, aria-command-name, aria-input-field-name,
aria-required-parent, meta-refresh, role-img-alt, scrollable-region-focusable, select-name,
svg-img-alt, td-headers-attr: each 1-4 ACT cases, too few for the bar). Rules that rarely fail on
real sites and have no ACT rule (table-without-headers 3/3, placeholder-only-label, aria references)
still lack the evidence: review. Per-rule counts: RESULTS-v0.7.md "Pooled-evidence gate".

## State engine heuristics (engine/state/)

| ID | Where | What | Replacement |
|---|---|---|---|
| S1 | probe.js `ARRAY_HINTS` | Calling map/filter/forEach... on a value means it's a list | Observation of an actual call; ambiguous methods (length, slice, includes) are excluded. Keep. |
| S2 | probe.js `PROTOCOL` | then, toJSON, valueOf, toString, toLocaleString, constructor are language reads | ECMAScript spec; keep. |
| S3 | explore.js `PLANTED` | Path segments equal to values the engine planted are parameters | Provenance; keep. |
| S4 | infer.js `GARBAGE` | "Invalid Date", "NaN", "undefined", "[object Object]", "null" are JS's own wrong-type output | Language behaviour; keep, but "null" can be legitimate text: measure. |

(State engine v2 is being rewritten in another session; this table will be updated when it merges.)

## Personas and flows (engine/flows/)

Flows rules are new, so the precision gate reports every one as review until it is measured; each
finding keeps the measurement's own verdict in `claim`. These are the choices flows make that are not
read from a specification. None of them decides a fail by itself.

| ID | Where | What | Effect |
|---|---|---|---|
| F1 | discover.js | A pointer user sees as clickable: native/ARIA controls, own click listeners, and the pointer cursor where it starts | Nominates click probes only; a task exists only if the click observably does something |
| F2 | discover.js | Hover targets: own hover listeners, and elements a `:hover` rule matches with a selector after the `:hover` compound | Nominates hover probes only |
| F3 | discover.js | Navigation tasks are the links inside navigation landmarks (other links only inside content an interaction showed) | Which links become route tasks |
| F4 | forms.js `valueFor` | The value typed into a field is the simplest one its type accepts (e-mail `user@example.com`, text `Test`, number min or 1, ...); date/time/colour/file widgets are not filled | Policy, reported with each task; a value the browser rejects shows up as a baseline failure, not a finding |
| F5 | forms.js `invalidCandidates` | Candidate invalid values (`user` for e-mail, `x`/`1`/`-` for patterns, min-1, max+1, minlength-1) | Each must raise the ValidityState flag in the browser or the scenario is dropped |
| F6 | forms.js | Colour properties (color, background, border/outline colours, box-shadow, ...) vs others, to call a change "colour only" | 1.4.1 claim; pixel diffs in colour and grayscale are recorded as evidence |
| F7 | sr.js | The screen-reader persona is told visible text (target text, field `<label>` text else placeholder, submit text) and matches it in Orca's speech (normalised containment, engine/sr `says`) | A miss is located by DOM path and classified (no name: 4.1.2; name lacks the label: 2.5.3; not reached: review) |
| F8 | states.js | 422 as "the server rejected the submission" | RFC 9110's status for content it understood and cannot process |
| F9 | personas.js | Low vision = 320 x 256 CSS px (400% of 1280 x 1024); 1.4.10 gives the 320 width, the height follows the window | Viewport |

Run-time budgets: click probes 40, hover probes 20, navigation links 20, interaction depth 2,
Tab presses per cycle 400, invalid scenarios per form 6, watch with no input 10 s (also the longest
wait for focus-shown content to go away in the keyboard tour), Orca Tab steps 150 and line-by-line
steps 250, opening an explored state 3 attempts, one page state in the bench runner 20 min.

## Run-time budgets (cost bounds, not decisions)

| Name | Value | Where |
|---|---|---|
| SETTLE_BUDGET_MS | 2000 | engine/idle.js: longest wait for a page to finish reacting to input (v0.7: only work caused by the input counts) |
| OP_BUDGET_MS | 5000 | engine/check.js: one screenshot or similar browser operation |
| CHECK_BUDGET_MS | 120000 | engine/check.js: one check on one page |
| short timer cut-off | 1000 ms | engine/idle.js: longer timers are polling/autoplay, not a reaction |
| lookahead rounds | 3 | engine/state: learning rounds per hypothesis |
| hover triggers | 40 | engine/render-checks hoverContent: triggers tried per page |
| layer triggers | 30 | engine/render-checks layerFocus: triggers tried per page |
| probe page load | 20000 ms | engine/render-checks openProbe / layerFocus / selectChangesContext: loading the page copy |
| iframe Tab presses | focusable count + 5 | engine/check.js keyboardChecks: presses inside a frame before it is reported as a possible trap (review) |

Exceeding a budget is recorded (checkErrors) and never turned into a finding.

## WCAG numbers (from the standard, not chosen)

4.5:1 / 3:1 contrast, 24 px targets, 320 CSS px reflow, 200% text, text-spacing values (1.5 / 0.12em /
0.16em / 2em), 3 s audio, 5 s moving content: all from WCAG 2.2.
