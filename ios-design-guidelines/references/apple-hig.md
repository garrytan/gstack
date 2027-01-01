# Apple's guidance, condensed

Checked 2027-01-01 against the linked pages. These are paraphrases. Open the link when a detail
decides the design; add `.md` to a Human Interface Guidelines address to get it as plain text.
Items marked Judgment are ours, not Apple's.

Contents: Every screen · Navigation and toolbars · Sheets, alerts and dialogs · Input and search ·
Onboarding, permissions and purchases · Adaptive layout

## Every screen

**Layout** ([source](https://developer.apple.com/design/human-interface-guidelines/layout))
- Put the most important content near the top and leading edge. Use leading and trailing, never left and right, so right-to-left languages work.
- Group with space first, then shapes or separators. Hide secondary detail until it is wanted.
- Respect safe areas and system margins. Backgrounds and scrolling content reach the screen edges; controls and text stay inside.

**Type** ([source](https://developer.apple.com/design/human-interface-guidelines/typography))
- Use system text styles so Dynamic Type works. iOS body defaults to 17 pt; 11 pt is the minimum.
- Avoid Ultralight, Thin and Light weights. Use few typefaces. Custom fonts must scale and respond to Bold Text. In UIKit, set `adjustsFontForContentSizeCategory` and scale custom fonts with `UIFontMetrics`.
- At large sizes, grow the content that matters first, and stack side-by-side items vertically.

**Color and Dark Mode** ([color](https://developer.apple.com/design/human-interface-guidelines/color), [Dark Mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode))
- Use semantic system colors, or custom colors with light, dark and increased-contrast variants. Don't hard-code system color values.
- One color, one meaning. Never rely on color alone.
- Apple advises against an app-only appearance setting. Reading themes that change the page are a content choice, so they are a reasonable exception (Judgment).

**Liquid Glass**, iOS 26 and later ([source](https://developer.apple.com/design/human-interface-guidelines/materials))
- It belongs to the control and navigation layer. Don't put it in the content layer, except for controls such as sliders and toggles that take it on while being used.
- Apps built with the iOS 26 SDK or later get it on standard bars, sheets and controls. Remove custom bar backgrounds first. Use it on custom controls sparingly, and don't stack glass on glass (Judgment).
- The clear variant is only for controls over visually rich media. Over bright media, consider a dark dimming layer at 35% opacity.
- Keep tint for the primary action or status.
- Where content scrolls under controls, use a scroll edge effect instead of a solid bar background.
- In SwiftUI, apply it with `.glassEffect()` or the `.glass` button style and group neighbors in a `GlassEffectContainer`. In UIKit use `UIGlassEffect` and `UIGlassContainerEffect`.

**Accessibility** ([source](https://developer.apple.com/design/human-interface-guidelines/accessibility))
- Controls: Apple's default is 44x44 pt and its floor is 28x28 pt. Keep the hit area at 44x44 pt even when the visible control is smaller (Judgment). Leave about 12 pt around controls with a visible edge and about 24 pt around those without.
- Contrast: 4.5:1 for text up to 17 pt, 3:1 from 18 pt. Apple's table also allows 3:1 for bold text at any size; hold small bold text to 4.5:1 anyway (Judgment).
- Give every gesture an on-screen alternative. Pair sound with something visible and a haptic.

**Motion and feedback** ([motion](https://developer.apple.com/design/human-interface-guidelines/motion), [feedback](https://developer.apple.com/design/human-interface-guidelines/feedback), [haptics](https://developer.apple.com/design/human-interface-guidelines/playing-haptics))
- Motion explains a change; it is brief, can be interrupted and is never the only signal. Don't animate frequent actions beyond what the system does.
- Put status next to the thing it describes. Use haptics for their documented meanings.

**Loading** ([source](https://developer.apple.com/design/human-interface-guidelines/loading))
- Show something at once, such as the layout with placeholders, and replace it as content arrives. Let people keep using the rest of the app.
- Use determinate progress when the length is known.

**Words** ([source](https://developer.apple.com/design/human-interface-guidelines/writing))
- Buttons say what happens: "Delete Book", not "OK". Errors say what happened and what to do next, without blame.

## Navigation and toolbars

**Tab bars** ([source](https://developer.apple.com/design/human-interface-guidelines/tab-bars))
- Tabs navigate; they don't act. Keep them few, labeled with single words where possible, and visible as people move between sections.
- Don't hide or disable a tab because it is empty. Explain the emptiness inside. Badges are for critical information.
- Avoid having so many that some fall into a More tab. On iPad, a tab bar can convert to a sidebar.
- A dedicated search tab sits at the trailing end. The bar can minimize on scroll, and an attached accessory such as a mini player moves inline with it. In SwiftUI: `Tab(role: .search)`, `tabBarMinimizeBehavior`, `tabViewBottomAccessory`.

**Toolbars** ([source](https://developer.apple.com/design/human-interface-guidelines/toolbars))
- Title the view, not the app. Apple's toolbars page suggests keeping titles under 15 characters. Use the standard Back and Close symbols; replacing the system Back button can break swipe-back (Judgment). Large titles help people stay oriented as they scroll.
- One prominent action, on the trailing side. Group the rest by function; put the least used in a More menu.
- Prefer system symbols without added borders, at the weight of nearby text; use a word when no symbol is widely understood. Don't paint custom bar backgrounds.

**Lists** ([source](https://developer.apple.com/design/human-interface-guidelines/lists-and-tables))
- Use lists for text that people scan. Keep row text short; move detail to the next screen.

## Sheets, alerts and dialogs

**Sheets** ([source](https://developer.apple.com/design/human-interface-guidelines/sheets))
- For short, self-contained tasks. Show one at a time. Don't use them to navigate the app.
- Offer the medium detent when a partial view is useful, with a grabber if it resizes.
- Support swipe to dismiss. If that would lose changes, confirm first. When edits wait for confirmation, pair Done or Save with Cancel. When changes apply live or the sheet is read-only, use Done or Close alone. Back belongs only inside a multi-step sheet.

**Alerts** ([source](https://developer.apple.com/design/human-interface-guidelines/alerts)) and **action sheets**, `confirmationDialog` in SwiftUI ([source](https://developer.apple.com/design/human-interface-guidelines/action-sheets))
- Alerts are for critical, actionable information. Don't show one at launch, or for a common action that can be undone. Prefer Undo.
- Use an action sheet for choices about something the person just started. Keep it short enough that it never scrolls. On iPad, a UIKit action sheet needs a `popoverPresentationController` anchor or it crashes.
- In an alert, use the destructive style for a destructive action the person didn't deliberately choose. Apple's example: after someone picks Empty Trash, the confirming Empty Trash button is not styled destructive. In an action sheet, give destructive choices the destructive style and put them at the top, with Cancel at the bottom. In a context menu, list them last. Any alert with a destructive action needs Cancel; an alert that only informs needs just a dismiss button.

## Input and search

**Text fields** ([source](https://developer.apple.com/design/human-interface-guidelines/text-fields))
- Offer choices instead of typing when you can. Match the keyboard to the content, and keep a visible label because placeholder text disappears.
- Check a field when the person leaves it or submits, whichever suits it, and show the problem beside it.
- Set the content type so AutoFill works. Keep the active field and its submit button above the keyboard (Judgment).

**Search** ([source](https://developer.apple.com/design/human-interface-guidelines/searching))
- If search matters, give it a primary place. Prefer one place that searches everything, and always show the scope.
- Suggest recent or likely searches, and let people clear their history.

## Onboarding, permissions and purchases

**Onboarding** ([source](https://developer.apple.com/design/human-interface-guidelines/onboarding))
- Get people into the app fast. Teach by doing. Use good defaults and postpone setup that isn't essential.
- Let people experience the app before asking for a rating or purchase.
- If the app has accounts, check the sign-in and account deletion rules in the [review guidelines](https://developer.apple.com/app-store/review/guidelines/).

**Permissions** ([source](https://developer.apple.com/design/human-interface-guidelines/privacy))
- Ask when a feature needs it, not at launch, unless the app can't work without it.
- The purpose string is one specific, complete sentence about the benefit.
- A screen shown before the system alert has one button, which opens the alert. Call it "Continue" or "Next", never "Allow". Don't add Close, Skip or "Not now", and never picture or imitate the alert.
- Design the denied state: what still works, and a way to Settings (Judgment).

**Subscriptions** ([source](https://developer.apple.com/app-store/subscriptions/), [review rules](https://developer.apple.com/app-store/review/guidelines/))
- Read both pages with `curl -fsSL` before finalizing a paywall; the rules change and vary by region. They are ordinary web pages, so don't add `.md`. Save each to a temporary file and search it: the review rules for section 3.1.2, the subscriptions page for "free trial". If that text isn't there, use the rules below, give the checked date and say the live check failed.
- Make the amount that will be billed the clearest price. Show what is included, the trial length, what happens after it and how to cancel. Include Restore Purchases, terms and privacy.

## Adaptive layout

**Any size** ([source](https://developer.apple.com/design/human-interface-guidelines/layout))
- Choose layouts by size class and available space, never by device name or orientation.
- Keep features and state the same at every size. Wider space may show one more level, such as a list beside its detail.

**iPad** ([iPadOS](https://developer.apple.com/design/human-interface-guidelines/designing-for-ipados), [split views](https://developer.apple.com/design/human-interface-guidelines/split-views))
- Use the space for content and fewer modals; don't stretch the phone layout.
- Windows resize freely, so test in-between widths. Highlight the selection in every pane that leads to the detail.
- Support keyboard, pointer and drag and drop where they help. Give a hidden pane more than one way back.

**iPhone Duo** ([source](https://developer.apple.com/design/human-interface-guidelines/designing-for-iphone-duo))
- Compact width on the outer display and regular width on the inner display cover the poses. Don't make a layout per pose.
- On the outer display, and on the inner display in landscape, the system puts toolbars, tabs and navigation controls on the side. Standard components do this for you; don't rebuild a top bar there.
- Keep content clear of reserved regions: the outer camera always, the inner camera while active, the fold when partly folded. Read them live, since they change. Custom layouts use `ReservedRegion`.
- When it folds, move only what must move. Split panes line up with the fold; grids work best with an even number of columns.
- Opening or closing keeps the person's place, selection and draft.
- Preview the poses with Device Hub in Xcode.
