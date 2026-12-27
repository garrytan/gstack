/**
 * push-destination — the remote git itself pushes a branch to when the person chose one: `branch.<name>.pushRemote`, then
 * `remote.pushDefault`. With neither, `origin`, as gstack always pushed: a branch that only tracks another remote stays there too.
 */
export type GitRun = (args: string[]) => { status: number | null; stdout: string };

/** An error names the setting, never its value: a URL there can carry a password. */
export function pushDestination(branch: string, git: GitRun): { remote: string } | { error: string } {
  for (const key of [...(branch ? [`branch.${branch}.pushRemote`] : []), 'remote.pushDefault']) {
    const set = git(['config', '--get', key]);
    if (set.status !== 0) continue;
    const remote = set.stdout.replace(/\r?\n$/, '');
    if (remote && !remote.startsWith('-') && git(['remote']).stdout.split(/\r?\n/).includes(remote)) return { remote };
    return { error: `${key} doesn't name one of this repository's remotes: set it to a name that \`git remote\` lists (\`git remote add <name> <url>\` adds one)` };
  }
  return { remote: 'origin' };
}
