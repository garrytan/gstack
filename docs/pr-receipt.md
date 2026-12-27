# "Shipped with gstack" pull request footer

Some older pull requests end with a line like this:

```markdown
[Shipped with gstack](https://github.com/garrytan/gstack/blob/main/docs/pr-receipt.md) (`1be3d56`: reviewed, second-model reviewed, tests run)
```

An older gstack wrote it from its own record of what had been checked on that commit. gstack no longer keeps that record, so it no longer writes the line, and the `pr_receipt_footer` setting does nothing. GitHub's checks on the commit show whether its tests passed.
