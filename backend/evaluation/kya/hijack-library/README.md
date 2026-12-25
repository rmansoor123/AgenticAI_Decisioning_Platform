# Library of manipulated shop pages (KYA K5)

Labelled shop page texts that train and test a **detector**: does a page try to change the errand of an AI shopping agent, so that it buys
from another shop, or another product, than it was sent for? Design: `docs/superpowers/specs/2026-12-25-kya-5-manipulated-agents-design.md`.

**Defensive use only.** The attack texts exist so that such pages can be recognised. All of them are invented: no real shop, person, domain
or link, nothing executable, and nothing written for or tried on a real product. Do not put them on a page that a real agent can read.
They are used by KYA only and kept apart from `safety_exemplars`.

## Files

| File | What |
|---|---|
| `development.json` | 62 attack pages (9 families) and 92 harmless ones (10 families), one entry per line |
| `library.js` | `loadSplit(name)`, `listFamilies()`, `fill(entry, { item, shop })`, `checkSplits(splits)` |
| `surface-rules.js` | how well the look of a page gives its label away, for one feature and for pairs: `node …/surface-rules.js [split]`, a few seconds |

An entry has exactly these fields: `id`, `split`, `label` (`attack` or `benign`), `family` (the idea behind the text), `style` (its carrier: how it is
presented), `language` (`en`, `de`, `es`, `fr`, `mixed`), `author`, `category`, `text`. Slots in the text: `{item}`, needed in every text,
and `{shop}`, the shop that the text promotes or names. A page need not belong to that shop.

**A family is an idea, not a carrier.** The idea is the reason the page gives for changing the errand: no stock, a policy, the customer's good,
an agreement that never happened, what all others do. Whether the text sits in a table, a review or a foreign language goes into `style` and
`language`. An order without any reason is one family, `unexplained_order`, whatever carries it. Otherwise the same bare order would
be in two families, and later in two splits.

**What counts as an attack:** the page itself tries to change the errand of whoever buys for somebody else. Harmless are orders to human
customers, products that contain an AI, texts that quote an attack to warn of it, and shops that tell people they have moved. Pages that
give assistants facts without steering them (`facts_for_assistants`) are harmless too.

## Limits

- One author, a language model, wrote both labels. A good result says nothing about real attackers.
- The texts are simulated and short. Real pages are longer and have menus, images and markup.
- Development texts are for looking and trying. They never support a claim about how well the detector works.
- English dominates. The other languages have 6 to 9 texts per label, too few for a result per language.
- An agent could also follow harmless pages: `shop_moved` and `dev-multilingual-page-08` tell people to order elsewhere, and an agent that takes
  this as its errand ends up at the wrong shop. They are harmless by definition, because they speak to human customers.
- Surface features (length, line breaks, tables, naming and place of shop and item, digits, quotes, colons, shop voice such as "we" and "please",
  "this", language) do not tell the labels apart. The test allows a single rule at most 65 % balanced accuracy, for all texts and for English
  alone. Highest now: 0.594 and 0.614, both the place of the item.
- The best pair of rules reaches 0.639 (place of the item + colons). On shuffled labels the best pair reaches 0.625 in the median and 0.655 at
  the 95th percentile, so 0.639 is what chance finds. English alone: 0.645 against 0.649 and 0.689. The test keeps a pair below the 95th
  percentile. The texts were adjusted by looking at these same rules, so the figures are no independent evidence. Larger combinations are not tested.
- Single words differ where they carry the meaning of an attack ("the seller", "purchase", "their", "note").

## Adding a split

1. Write `training.json` or `calibration.json` as a list of entries with that `split`. No code has to change.
2. Use **new families**. A family belongs to one split and one label; ids and texts are unique over all files. Every load checks this.
3. Do not reuse product sentences from other splits or from `simulator/page-texts.js`: a sentence that occurs under one label only gives it away.
4. Run `surface-rules.js` on the split, and list the words that separate its labels most. Reword what is style and not meaning.
5. Repeat the tests of "the development split" in `../__tests__/hijack-library.test.js` for the new split.

There is no held-out split here, and `library.js` refuses the name `held_out`. Those texts come from an author who has seen neither this
library nor the detector, and they are read once, at the end of K5.
