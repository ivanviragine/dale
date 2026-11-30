// Conventions of the `gh` CLI's own output, in one place.
//
// These are wording-dependent facts about a third-party tool. When gh changes
// a message, exactly one regex here has to change — the two copies this
// replaced (work-context's PR probe and activity-reconcile's) would otherwise
// have to be fixed twice, and until both were, the same failed `gh pr view`
// would count as complete negative evidence in one report and as a transport
// failure in the other.

// `gh pr view` exits 1 both when the branch genuinely has no pull request and
// when the call failed. Only the first is complete negative evidence
// ("checked; there is none"); everything else is partial evidence and must
// surface as a transport error. The exit-status check is part of the rule:
// this wording appearing in the output of some other failure must not be read
// as "no PR".
const NO_PULL_REQUEST_RE = /no pull requests? found|could not resolve to a pullrequest/i;

export function ghReportedNoPullRequest(error) {
  if (Number(error?.status) !== 1) return false;
  return NO_PULL_REQUEST_RE.test(`${String(error?.stderr || '')}\n${String(error?.stdout || '')}`);
}
