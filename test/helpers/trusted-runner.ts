/** The two runs-on conditions that send a trusted run to a Ubicloud runner and everything else to GitHub's. */
const SAME_REPO = "github.event.pull_request.head.repo.full_name != '' && github.event.pull_request.head.repo.full_name == github.repository";
export const trustedRunner = (label = 'ubicloud-standard-2') =>
  `\${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && ${SAME_REPO})) && '${label}' || 'ubuntu-24.04' }}`;
export const trustedTargetRunner = (label = 'ubicloud-standard-2') =>
  `\${{ (github.event_name == 'pull_request_target' && ${SAME_REPO}) && '${label}' || 'ubuntu-24.04' }}`;
