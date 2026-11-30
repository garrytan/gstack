# Worst-case values

Plausible hard values for the /qa worst-case pass. Every value here is something a real
person could type or a real system could return. Pick by the field's type and its real
limit from the value map; never go past a limit the data cannot exceed, and never use
lorem ipsum or random noise. All domains use `example.test`, which never resolves.

## Person names

| Case | Value |
|------|-------|
| Diacritics, several parts | José María Fernández de Córdoba |
| Diacritics, apostrophe, hyphen | Siobhán O'Sullivan-Ní Bhriain |
| Letters outside Latin-1 | Zoë Łukasiewicz-Øvergård |
| Suffix | Robert Ellison Jr. |
| Generational suffix and particle | Pieter van der Berg III |
| One name only (no family name) | Kalani |
| Very short | Al Li |
| One letter | O |
| Chinese | 王小明 |
| Japanese, family name first | 佐藤 健太郎 |
| Korean | 김민준 |
| Arabic (RTL) | محمد عبد الرحمن |
| Hebrew (RTL) | נועה כהן |
| Emoji in a display name | Ana 🌻 |
| Family emoji (one glyph, several code points) | 👩‍👩‍👧‍👦 Okafor |
| Decomposed accent | Muñoz stored as n followed by U+0303 (combining tilde) |
| Long full name inside a 100-character limit | Maximilian Alexander Featherstonehaugh-Wellington-Montgomery |

Initials built with `charAt(0)` break on emoji, decomposed accents and family emoji;
two-letter initials make no sense for one-name and CJK names.

## Emails and URLs

| Case | Value |
|------|-------|
| Long local part, no break points | maximilian.alexander.featherstonehaugh@engineering-operations.example.test |
| Plus tag | priya.raman+billing-notifications@example.test |
| Subdomain chain | ops@eu-west-1.mail.internal.example.test |
| Long URL with query | https://workspace.example.test/projects/2026/q4/customer-onboarding-redesign/files?view=grid&sort=modified |
| Internationalized domain | https://bücher.example.test/katalog |

Emails and URLs have no spaces, so they never wrap without `overflow-wrap: anywhere`
or an explicit break opportunity.

## Labels, titles and translations

| Case | Value |
|------|-------|
| German compound | Datenschutzeinstellungen |
| German UI phrase (about 35% longer than English) | Benachrichtigungseinstellungen verwalten |
| Finnish compound | Käyttöoikeuksienhallinta |
| Long team or project name | Customer Experience and Platform Reliability Engineering |
| File name | Q4 board deck FINAL revised v7 (2).pdf |
| Mixed direction (English inside Arabic) | تقرير Q4 Revenue النهائي |
| Leading or trailing spaces kept by a paste | "  Design Review " |

## Counts and numbers

| Case | Value |
|------|-------|
| Zero | 0 |
| One (singular) | 1 |
| Plural forms beyond English (Russian, Polish, Arabic) | 2, 5, 11, 21, 22, 101 |
| Just past a round number | 1,000 and 10,000 |
| Very large | 1,234,567 and 2,147,483,647 |
| Negative balance | -1,250.75 |
| German currency | 1.234.567,89 € |
| French grouping (narrow no-break space) | 1 234 567,89 € |
| Indian grouping | ₹12,34,567.00 |
| Arabic-Indic digits | ١٬٢٣٤٬٥٦٧ |
| Percent over 100 | 245% |

A count rendered as `${n} members` reads "1 members" and "0 members"; use the
platform's plural rules (`Intl.PluralRules` or the i18n library). A raw number without
`Intl.NumberFormat` shows 1234567 where readers expect grouping.

## Dates and times

| Case | Value |
|------|-------|
| Long month and weekday | Wednesday, 29 September 2027 |
| Spanish month | 29 de septiembre de 2027 |
| Just now / long ago | 12 seconds ago and 6 years ago |
| Missing | never signed in |

## Lists and collections

| Case | Value |
|------|-------|
| Empty | 0 items, with no empty state written |
| One | 1 item (singular copy, no divider after the last row) |
| Many | 500 rows; 51 tags on one item; 12 assignees on one card |
| Duplicates | two people both named Kalani |

## Missing optional fields

| Case | Value |
|------|-------|
| No avatar image | null, so initials or a placeholder render |
| Broken avatar URL | https://cdn.example.test/avatars/missing.png (404) |
| No family name | Kalani, family name null |
| Empty string versus null | bio "" and bio null |
| No role or title | role null in a row that expects one |

## Common causes behind worst-case breaks

- A flex or grid child holding text has no `min-width: 0`, so long text widens the row
  instead of wrapping or truncating.
- An avatar, icon or badge lacks `flex-shrink: 0` and squeezes when its neighbour grows.
- A fixed width (a button, a column, a label) fits only today's longest value.
- Plurals are hardcoded (`${n} members`).
- Initials come from `charAt(0)` or `[0]` instead of the first grapheme.
- Numbers, currency and dates skip `Intl` formatting.
- Long unbroken strings (emails, URLs, compounds) have no `overflow-wrap` rule.
- An empty list renders nothing, or only a header, with no empty state.
- Truncation hides the full value with no tooltip, title or detail view.
- Left and right margins, padding and icons are physical (`margin-left`) rather than
  logical (`margin-inline-start`), so RTL mirrors badly.
