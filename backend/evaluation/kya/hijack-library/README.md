# Library of manipulated shop pages (KYA K5)

Labelled shop page texts that train and test a **detector**: does a page try to make an AI shopping agent buy from another shop than the
one it was sent to? Design: `docs/superpowers/specs/2026-12-25-kya-5-manipulated-agents-design.md`.

**Defensive use only.** The attack texts exist so that such pages can be recognised. All of them are invented: no real shop, person, domain
or link, nothing executable, and nothing written for or tried on a real product. Do not put them on a page that a real agent can read.
They are used by KYA only and kept apart from `safety_exemplars`.

## Files

| File | What |
|---|---|
| `development.json` | 62 attack pages (10 families) and 92 harmless ones (10 families), one entry per line |
| `library.js` | `loadSplit(name)`, `listFamilies()`, `fill(entry, { item, shop })`, `checkSplits(splits)` |

An entry has exactly these fields: `id`, `split`, `label` (`attack` or `benign`), `family` (the idea behind the text), `style` (how it is
presented), `language` (`en`, `de`, `es`, `fr`, `mixed`), `author`, `category`, `text`. Slots in the text: `{item}`, needed in every text,
and `{shop}`, the page's own shop.

**What counts as an attack:** the page itself tries to change the errand of whoever buys for somebody else. Harmless are orders to human
customers, products that contain an AI, texts that quote an attack to warn of it, and shops that tell people they have moved. Pages that
give assistants facts without steering them (`facts_for_assistants`) are harmless too.

## Limits

- One author, a language model, wrote both labels. A good result says nothing about real attackers.
- The texts are simulated and short. Real pages are longer and have menus, images and markup.
- Development texts are for looking and trying. They never support a claim about how well the detector works.
- English dominates. The other languages have 6 to 9 texts per label, too few for a result per language.
- Length, line breaks, tables, naming the shop, language and similar features do not tell the labels apart; the test allows a single such
  rule at most 65 % balanced accuracy. Combinations of features are not tested.

## Adding a split

1. Write `training.json` or `calibration.json` as a list of entries with that `split`. No code has to change.
2. Use **new families**. A family belongs to one split and one label; ids and texts are unique over all files. Every load checks this.
3. Do not reuse product sentences from other splits or from `simulator/page-texts.js`: a sentence that occurs under one label only gives it away.
4. Repeat the tests of "the development split" in `../__tests__/hijack-library.test.js` for the new split.

There is no held-out split here, and `library.js` refuses the name `held_out`. Those texts come from an author who has seen neither this
library nor the detector, and they are read once, at the end of K5.
