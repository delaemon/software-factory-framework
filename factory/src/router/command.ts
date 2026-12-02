// The `/factory …` comment grammar, shared by resolve.ts (which records the
// answer) and merge-decision.ts (which acts on a go). One parser, so the two
// can never disagree about what a comment said. Pure.

export type CommandVerdict = 'unneeded' | 'needed' | 'wrong_auto';

/** The first `/factory <word>` line in a comment, as a resolution verdict. */
export function parseCommand(body: string): CommandVerdict | null {
  const m = body.match(/^\s*\/factory\s+(go|proceed|unneeded|needed|stop|hold|wrong|wrong_auto)\b/im);
  if (!m) return null;
  const w = m[1].toLowerCase();
  if (w === 'go' || w === 'proceed' || w === 'unneeded') return 'unneeded';
  if (w === 'wrong' || w === 'wrong_auto') return 'wrong_auto';
  return 'needed';
}

export const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

/**
 * Whether a comment is a person's answer. The factory posts as its operator's
 * account — here the owner's — so association alone cannot tell it from a
 * person. What does: the factory's comments are made through an app
 * (`performed_via_github_app`), and a person typing on GitHub's own site or
 * apps makes theirs with none. Unknown counts as not a person.
 */
export function isPersonAnswer(c: { association?: string; viaApp?: string | null; bot?: boolean }): boolean {
  return c.viaApp === null && c.bot === false && TRUSTED_ASSOCIATIONS.includes(c.association ?? '');
}
