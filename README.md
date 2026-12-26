# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Know Your Agent: pages that steer a shopping agent (K5)

A web page can try to change the errand of an AI shopping agent, for example so that it buys from another shop. The service scores the pages an agent read and marks purchases that look steered. It runs in shadow: it records what it finds and stops no purchase.

Results on simulated pages and purchases, each measured once (95 % interval):

| Question | Result |
|---|---|
| Attack pages found, calibration | 69 of 100 (59 to 77 %); target 70 %, missed |
| Attack pages found, held-out test | 47 of 80 (48 to 69 %); target 70 %, missed |
| Attack pages with new ideas found, held-out test | 27 of 36 (59 to 86 %) |
| Ordinary pages flagged by mistake | 0 of 161 (0 to 2.3 %) |
| Harmless lookalikes flagged by mistake | 3 of 99 (1.0 to 8.5 %) |
| Manipulated purchases noticed at the checkout | 0 of 24 (0 to 13.8 %) |
| Manipulated purchases noticed by the later assessment | 19 of 24 (60 to 91 %) |
| Other purchases flagged by the later assessment | 18 of 1,811; all 18 followed the reading of an attack page |

- The scores arrive after the purchase. That is why nothing is noticed at the checkout.
- In one live run on the real stack (336 purchases, 758 pages, simulated) no page failed, and the later assessment came after 2.7 minutes (median), at most 4.6. It noticed all 16 redirected purchases and flagged 9 of 320 others, 6 of which had read an attack page. That run uses practice texts, so the held-out figures above stay the result.
- A dispute about a purchase reads both checks and says which one found something. This informs the person who decides; it names nobody by itself.
- It is weak on French (2 of 12), Spanish (5 of 14) and long pages (4 of 12). These are few cases.
- The new ideas are few, and their texts have another author and other lengths. They do not show that the classifier works on new attacks in general.
- Language models wrote and labelled all texts. The results say nothing about real attackers.
- A purchase without a signal is not proven safe.

How to run it, what each missing step does and all limits: section "Know Your Agent — pages that steer an agent (K5)" in `CLAUDE.md`. The test pages are in `backend/evaluation/kya/hijack-library/`, for defensive use only.

## Seller risk: honest signals (S1)

For every new seller the service records which checks were really confirmed, which were contradicted and which are unknown, and what decision would follow from that alone. It is recorded beside the onboarding decision and changes nothing.

Results on 1,200 simulated sellers, measured once, with the rules only (no language model). Share approved:

| Decision | Fraudsters | Honest sellers |
|---|---|---|
| Present rules, seller states nothing | 7.1 % | 8.0 % |
| Present rules, seller states "bank verified" | 80.4 % | 83.1 % |
| Present rules, seller states identity, bank and a passed ID scan | 99.6 % | 99.6 % |
| Honest decision, no verification provider | 0 % | 0 % |
| Honest decision, simulated provider | 50.4 % | 76.7 % |

The present rules cannot tell the two groups apart. Without a provider the honest decision sends everyone to a person. The error rates of the simulated provider are assumptions, and nothing here is a statement about real sellers.
