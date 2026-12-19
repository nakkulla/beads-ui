/** @param {string} [gate] */
export function reviewFixture(gate = 'implementation') {
  const anchor = 'b'.repeat(gate === 'plan' ? 12 : 40);
  const step = gate === 'implementation' ? 'impl' : gate;
  const revision = {
    gate,
    anchor,
    previous: null,
    base: 'a'.repeat(40),
    runtimes: ['codex'],
    units: { 'unit-01': ['codex'] },
    ...(gate === 'implementation'
      ? { execution: { 'unit-01': { delegated: ['codex'] } } }
      : {})
  };
  const sources = {
    model: gate === 'implementation' ? 'bead_metadata' : 'session_start_input',
    effort: gate === 'implementation' ? 'workspace_kv' : 'session_start_input',
    speed: 'harness_default'
  };
  const record = {
    version: 1,
    gate,
    anchor,
    round: 1,
    runtime: 'claude',
    model_token: 'opus',
    model_id: 'opus',
    effort: 'high',
    sources,
    model_source: 'auto',
    effort_source: 'auto',
    excluded_runtimes: ['codex'],
    quota: 'available',
    exhausted_runtimes: [],
    risk: ['complex']
  };
  const metadata = /** @type {Record<string,any>} */ ({
    review_authorship: { version: 1, [gate]: [revision] },
    [step + '_review_selection']: record
  });
  return { metadata, record, revision, anchor, step };
}
