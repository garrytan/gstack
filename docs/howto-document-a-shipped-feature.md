# How to document a feature before it ships

Correct the pages your branch made wrong, then write the pages it's missing. `/gstack-ship` already corrects the docs its own change makes wrong; do this for a long branch, a whole release, or a feature that needs new pages.

## Before you start

- Install both skills, which aren't in the default set: `~/.claude/skills/gstack/setup --add-include document-release,document-generate`
- Check out the branch with its work committed. You don't need a pull request.

## 1. Correct what's wrong

```
/document-release
```

It goes through the branch commit by commit, writes down what was true before and what is true now, and corrects each sentence in the docs that still says the old thing. At the end it lists what was wrong by page, and what it couldn't confirm.

To cover a release that's already on the main branch, name the range: `/document-release everything since v2.3.0`.

## 2. Write what's missing

```
/document-generate
```

When it asks about scope, name the feature and the kind of page you want: a reference, a how-to, a tutorial or an explanation. It reads the code first, then writes the pages.

## 3. Check the result

Read the diff. Open each new page and follow its links, and run one of the commands it shows.

## If something looks off

- **A tutorial takes 8 steps to reach a working result.** Three is the aim. Run `/document-generate` again and ask it to shorten the page.
- **A reference page names something that isn't in the code.** File a bug with the text and the code.

## Related

- [First time using `/document-generate`](./tutorial-document-generate.md)
- [Why gstack uses the Diataxis framework](./explanation-diataxis-in-gstack.md)
- [`document-release/SKILL.md`](../document-release/SKILL.md) and [`document-generate/SKILL.md`](../document-generate/SKILL.md)
