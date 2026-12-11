// Pi runs setup as a native command, while the Claude Code reference has the model follow setup-pstack/SKILL.md.
// The outcomes match the upstream steps, which the named tests check, but the mechanism differs, so every branch
// waits for the operator's decision.
export default []

const native = (branch, outcome, tests) => ({
  branch,
  status: 'difference',
  approved: 'D2',
  evidence: `Pi's native setup ${outcome} (${tests.map((test) => `\`${test}\``).join(', ')}). The reference model performs the same setup-pstack step from the skill text and writes ~/.claude/rules/pstack-models.md.`
})

export const accounted = [
  native('c>d', 'drafts aliases only and rejects a typed model when none is detected', ['test/integration/setup.test.ts']),
  native('c>e', 'drafts detected models and replaces old defaults with a note for each', ['test/integration/setup.test.ts']),
  native('i>j', 'reopens the editor with the submitted text after an unavailable slug', ['test/integration/setup.test.ts']),
  native('i>k', 'writes the settings only after confirmation', ['test/integration/session.test.ts']),
  native('m>n', 'offers to create the missing real-app verification skill', ['test/integration/session.test.ts']),
  native('m>o', 'skips an existing real-app verification skill', ['test/integration/session.test.ts']),
  native('o>p', 'offers to create the missing formal verification skill', ['test/integration/session.test.ts']),
  native('o>q', 'skips an existing formal verification skill', ['test/integration/session.test.ts']),
  native('q', 'ends with the saved settings', ['test/integration/session.test.ts'])
]
