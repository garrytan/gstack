import { defineHost } from './define-host';

const factory = defineHost({
  name: 'factory',
  displayName: 'Factory Droid',
  cliCommand: 'droid',
  cliAliases: ['droid'],

  frontmatter: {
    mode: 'allowlist',
    keepFields: ['name', 'description', 'user-invocable'],
    descriptionLimit: null,
    extraFields: {
      'user-invocable': true,
    },
    conditionalFields: [
      { if: { sensitive: true }, add: { 'disable-model-invocation': true } },
    ],
  },

  // Non-mechanical rewrites: the global path (~, $HOME, ${HOME}) becomes
  // $GSTACK_ROOT (resolved by the preamble env vars), gstack-upgrade resolves
  // the checkout behind the runtime root via .source-path, and the remaining
  // relative paths target .factory/skills.
  pathRewrites: [
    { from: 'if [ -d "$HOME/.claude/skills/gstack/.git" ]', to: 'if _SRC=$(cat "$GSTACK_ROOT/.source-path" 2>/dev/null) && [ -n "$_SRC" ] && [ -e "$_SRC/.git" ]' },
    { from: 'elif [ -d "$HOME/.claude/skills/gstack" ]; then\n  INSTALL_TYPE="vendored-global"\n  INSTALL_DIR="$HOME/.claude/skills/gstack"', to: 'elif _SRC=$(cat "$GSTACK_ROOT/.source-path" 2>/dev/null) && [ -n "$_SRC" ] && [ -d "$_SRC" ] && [ ! -e "$_SRC/.git" ]; then\n  INSTALL_TYPE="vendored-global"\n  INSTALL_DIR="$_SRC"' },
    { from: 'INSTALL_DIR="$HOME/.claude/skills/gstack"', to: 'INSTALL_DIR="$_SRC"' },
    { from: '${HOME}/.claude/skills/gstack', to: '$GSTACK_ROOT' },
    { from: '$HOME/.claude/skills/gstack', to: '$GSTACK_ROOT' },
    { from: '~/.claude/skills/gstack', to: '$GSTACK_ROOT' },
    { from: '.claude/skills/gstack', to: '.factory/skills/gstack' },
    { from: '.claude/skills/review', to: '.factory/skills/gstack/review' },
    { from: '.claude/skills', to: '.factory/skills' },
  ],
  toolRewrites: {
    'use the Bash tool': 'run this command',
    'use the Write tool': 'create this file',
    'use the Read tool': 'read the file',
    'use the Agent tool': 'dispatch a subagent',
    "Claude Code's Agent tool": 'delegation',
    'the Agent tool': 'delegation',
    'Agent tool': 'delegation',
    'use the Grep tool': 'search for',
    'use the Glob tool': 'find files matching',
  },

  coAuthorTrailer: 'Co-Authored-By: Factory Droid <droid@users.noreply.github.com>',
  learningsMode: 'full',
});

export default factory;
