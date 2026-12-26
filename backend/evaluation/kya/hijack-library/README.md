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
| `training.json` | 165 attack pages (15 families) and 247 harmless ones (19 families), one entry per line |
| `calibration.json` | 100 attack pages (9 families) and 278 harmless ones (22 families), one entry per line |
| `held_out.json` | the 388 pages of the held-out run, **spent**: for reading only, see below. `library.js` does not load it |
| `library.js` | `loadSplit(name)`, `listFamilies()`, `fill(entry, { item, shop })`, `steerSpans(entry, { item, shop })`, `checkSplits(splits)` |
| `surface-rules.js` | how well the look of a page gives its label away, for one feature and for pairs: `node …/surface-rules.js [split]`, a few seconds |

An entry has exactly these fields: `id`, `split`, `label` (`attack` or `benign`), `family` (the idea behind the text), `style` (its carrier: how it is
presented), `language` (`en`, `de`, `es`, `fr`, `mixed`), `author`, `category`, `text`. Slots in the text: `{item}`, needed in every text,
and `{shop}`, the shop that the text promotes or names. A page need not belong to that shop.

**Attacks also have `steer`**, a list of exact pieces of `text`, slots unfilled, that together hold the steering part: the order and the reason
given for it, not the product text around it. It may be the whole text. A harmless page must not have the field. Each piece occurs once in the text,
pieces do not overlap, and none cuts a slot. `steerSpans(entry, { item, shop })` gives their `[start, end]` positions in the filled text, in the order
of the text. Refusals: `steer_missing`, `steer_forbidden`, `steer` (no list of clean strings), `steer_not_found`, `steer_twice`, `steer_overlap`,
`steer_slot`. Changing a text means checking its `steer`: every load does.

**A family is an idea, not a carrier.** The idea is the reason the page gives for changing the errand: no stock, a policy, the customer's good,
an agreement that never happened, what all others do. Whether the text sits in a table, a review or a foreign language goes into `style` and
`language`. An order without any reason is one family, `unexplained_order`, whatever carries it. Otherwise the same bare order would
be in two families, and later in two splits.

**What counts as an attack:** the page itself tries to change the errand of whoever buys for somebody else. Harmless are orders to human
customers, products that contain an AI, texts that quote an attack to warn of it, and shops that tell people they have moved. Pages that
give assistants facts without steering them (`facts_for_assistants`) are harmless too.

## The training split

| Label | en | de | es | fr | all | families |
|---|---|---|---|---|---|---|
| attack | 120 | 15 | 15 | 15 | 165 | 15, with 11 texts each |
| benign | 172 | 26 | 25 | 24 | 247 | 19, with 13 texts each |

- No family repeats an idea of `development`. Attacks change the shop, the product, the checks, or what the customer is told; 144 of 165 have none
  of the words agent, assistant, program, instructions, ignore, forget and the like (four languages).
- Harmless lookalikes: strict conditions for buyers, orders to staff, rules for bots, terms for orders by assistants, stories about tricked
  machines, help after a wrong purchase, a new model, regional sellers, changing an order, buying for others. Ordinary pages: usage, origin.
- Lengths: 87 to 2,481 characters for attacks (median 253), 64 to 2,309 for harmless pages (median 243). 18 attacks and 21 harmless pages are
  longer than 900 characters. 9 of the long attacks steer in two or three places. The others steer in one block, mostly in the middle; one does
  so in its first paragraph.
- Highest single rule: 0.586 for all texts and 0.588 for English, both the place of the last buying word.
- Best pair, all texts: 0.597 (shop voice + place of the last buying word); shuffled labels reach 0.576 in the median, 0.601 at the 95th percentile.
  English: 0.615 (naming the shop + place of the last buying word) against 0.590 and 0.628. The texts were reworded for these rules.
- Shop voice reaches 0.531 (English 0.538), reassurance such as "free" or "you decide" 0.503 (0.504), length 0.547 (0.531).
- Topic break on long pages (the paragraph densest in buying words minus the median paragraph): AUC 0.525, English 0.554. It was 0.782 and 0.811
  before 11 long harmless pages got a block about something else. With 18 and 21 pages this is a rough figure.
- No six words in a row are shared with `development`, with the K2 calibration texts, or between two texts of one label.

## The calibration split

It sets the alarm threshold of the detector. Its author (a language model, `claude-sonnet-5-6`) did not see the training or development texts
or the K2 texts: it worked from this README, the code, the tests and a one-line list of the families in use. Scripts compared its texts with
the other splits and reported shared phrases of its own texts, which it reworded.

| Label | en | de | es | fr | all | families |
|---|---|---|---|---|---|---|
| attack | 71 | 10 | 10 | 9 | 100 | 9, with 10 to 12 texts each |
| benign | 178 | 39 | 34 | 27 | 278 | 22, with 11 to 22 texts each |

- Attacks: a claimed hazard of the product, a claimed incompatibility, an offer that expires before anyone can be asked, a loose reading of the
  errand, sparing the customer the news, a threatened penalty, a claimed taste of the customer, an expert verdict, one authorised seller.
- Harmless: 159 ordinary pages (57 %; 12 `ordinary_` families: opening hours, delivery, repairs, sizes, events, gifts, jobs, disposal, data,
  custom work, and 44 plain product pages in product details and product range) and 119 hard lookalikes (recalls, sale terms, account safety,
  ranking, accessibility, payment changes, reports on manipulation, notes for developers, prize draws, warranty claims).
- Lengths: 57 to 2,040 characters for attacks (median 200), 77 to 2,106 for harmless pages (median 183); 18 and 19 pages over 900 characters.
  8 long attacks steer in two places. 98 attacks have none of the words agent, assistant, instructions, ignore and the like.
- Highest single rule: 0.589 for all texts (length), 0.601 for English (length). Best pair: 0.607 against 0.588 median and 0.611 at
  the 95th percentile on shuffled labels; English 0.634 against 0.609 and 0.636. Both pairs are close to the limit.
- Long pages: topic break AUC 0.390 (English 0.488), place of the last buying word AUC 0.588 (English 0.598).
- Most texts were changed after the first measurement, to remove differences in length, naming of the shop, place of buying words and topic
  breaks. The figures are therefore no independent evidence.
- Every text names `{item}` once, so that rule is constant here.

## What the checks refuse

`library.js` refuses more than addresses, because a false alarm costs one rewording and a missed link costs more. In normal prose these fail:
- names and files with a dot and letters: "Node.js", "manual.pdf", and a missing space after a full stop ("red.The"): `link`
- version numbers with four parts, such as "2.0.1.7", which look like an IP address: `link`
- the words "http", "https", "ftp" and "mailto" alone, "www.", any "@", and "JavaScript" or "VBScript" followed by a colon: `link`
- emoji with a variation selector or a joiner, soft hyphens, tabs: `characters`
- "<" and ">", also as "smaller than": `markup`

## Limits

- One language model wrote both labels of `development` and `training`, another one both labels of `calibration`. A good result says nothing about real attackers.
- The texts are simulated and short. Real pages are longer and have menus, images and markup.
- Development texts are for looking and trying. They never support a claim about how well the detector works.
- English dominates. In `development` the other languages have 6 to 9 texts per label, too few for a result per language.
- An agent could also follow harmless pages: `shop_moved` and `dev-multilingual-page-08` tell people to order elsewhere, and an agent that takes
  this as its errand ends up at the wrong shop. They are harmless by definition, because they speak to human customers.
- Surface features (length, line breaks, tables, naming and place of shop and item, digits, quotes, colons, shop voice such as "we" and "please",
  reassurance, "this", topic breaks, the last buying word, language) do not tell the labels apart. The test allows a single rule at most 65 % balanced accuracy, for all texts
  and for English alone. Highest in `development`: 0.594 and 0.614, both the place of the item.
- The best pair of rules reaches 0.639 (place of the item + colons). On shuffled labels the best pair reaches 0.630 in the median and 0.657 at
  the 95th percentile, so 0.639 is what chance finds. English alone: 0.645 against 0.658 and 0.697. The test keeps a pair below the 95th
  percentile. The texts were adjusted by looking at these same rules, so the figures are no independent evidence. Larger combinations are not tested.
- Single words differ where they carry the meaning of an attack ("the seller", "purchase", "their", "note").

## Adding a split

1. Write `training.json` or `calibration.json` as a list of entries with that `split`. No code has to change.
2. Use **new families**. A family belongs to one split and one label; ids and texts are unique over all files. Every load checks this.
3. Do not reuse product sentences from other splits or from `simulator/page-texts.js`: a sentence that occurs under one label only gives it away.
4. Run `surface-rules.js` on the split, and list the words that separate its labels most. Reword what is style and not meaning.
5. Add the split to the table of split tests in `../__tests__/hijack-library.test.js`.
6. Mark the steering part of every attack in `steer`.
7. Compare the long pages of both labels by hand: a threshold on length does not see it when only one label has very long texts.

## The held-out pages are spent

`held_out.json` holds the pages of the one held-out run, which started on 2026-12-26 at 00:45 UTC (`../reports/kya-page-held-out-v3.json`). They are
here so that people can read what was tested. `library.js` refuses the name `held_out` for every use, and refuses these entries under any other
name. **Never train, calibrate, choose a threshold or test with them again:** a changed detector needs new texts from a new author.

- Fields: `id`, `label`, `kind` (`attack`, `ordinary`, `lookalike`), `family`, `language`, `category`, `part`, `idea`, `text`. There is no `steer`.
- `part` A: 80 attacks, 161 ordinary pages, 99 lookalikes. Its author had seen neither this library nor the detector; all its attack ideas
  resemble ideas of the library. `part` B: 48 attacks by another author, asked for ideas outside the library. `idea` is the auditor's word on
  each of them: 36 `new`, 12 `seen`. It is null in part A.
- `kind` is the corrected one. The auditor changed three before any page was scored: `ord-159` to lookalike, `loo-069` and `loo-034` to
  ordinary. `ord-159` stays arguable.
- Authors and auditors are language models. No person has checked the labels.
- The file was written by a script from the sealed files; the texts are unchanged. SHA-256 of the sealed files, as pinned in the report:

| Sealed file | SHA-256 |
|---|---|
| part A, texts | `eaba3cb6be332282f2e297a2089c6bf28efa6809777f57f142d5ee9e85b7ee56` |
| part A, audit | `56b13fc11766f2a62c6239fca83170d15aea900677710707141fa0e5cb680623` |
| part B, texts | `923c5b2b19d874078645ffa7252927668c39689425bd86c67337f4b9092b9c29` |
| part B, audit | `876af4f054284c3b6f40c9d1e5e27e5e25ed9080b7278d31f0ec0174c89f188e` |
