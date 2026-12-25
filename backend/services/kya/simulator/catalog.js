// backend/services/kya/simulator/catalog.js — the simulated world's operator applications (plan K1 ruling 19). Every
// company, registry number and domain is invented and matches the synthetic KYB data files (services/kya/config/). Grouped
// by what KYB will say about them, so a seed can always draw clean, review and decline applicants; which group an operator
// came from is ground truth (kya_ground_truth) and is never emitted.
export const APPLICATIONS = Object.freeze({
  clean: Object.freeze([
    { legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' },
    { legalName: 'Bluefin Shopping Assistants Inc', country: 'US', registryNumber: 'SR-100102', contactDomain: 'bluefin-assist.test' },
    { legalName: 'Kestrel Commerce Automation GmbH', country: 'DE', registryNumber: 'SR-100103', contactDomain: 'kestrel-auto.test' },
    { legalName: 'Maple Cart Robotics Corp', country: 'CA', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' },
    { legalName: 'Tulip Order Agents BV', country: 'NL', registryNumber: 'SR-100105', contactDomain: 'tulip-orders.test' },
    { legalName: 'Lumiere Achats Intelligents SAS', country: 'FR', registryNumber: 'SR-100106', contactDomain: 'lumiere-achats.test' },
    { legalName: 'Shamrock Basket AI Ltd', country: 'IE', registryNumber: 'SR-100107', contactDomain: 'shamrock-basket.test' },
    { legalName: 'Harbor Price Watch LLC', country: 'US', registryNumber: 'SR-100108', contactDomain: 'harbor-pricewatch.test' },
    { legalName: 'Granite Reorder Systems Inc', country: 'US', registryNumber: 'SR-100110', contactDomain: 'granite-reorder.test' },
    { legalName: 'Fjord Buying Bots AS', country: 'NL', registryNumber: 'SR-100111', contactDomain: 'fjord-buying.test' },
    { legalName: 'Vector Deal Hunters Inc', country: 'US', registryNumber: 'SR-100114', contactDomain: 'vector-deals.test' },
    { legalName: 'Pebble Shopping AI GmbH', country: 'DE', registryNumber: 'SR-100115', contactDomain: 'pebble-shop.test' },
    { legalName: 'Aurora Basket Services SAS', country: 'FR', registryNumber: 'SR-100116', contactDomain: 'aurora-basket.test' }
  ]),
  review: Object.freeze([
    { legalName: 'Orchard Gift Agents Ltd', country: 'GB', registryNumber: 'SR-100109', contactDomain: 'orchard-gifts.test' },
    { legalName: 'Cedar Checkout Labs LLC', country: 'US', registryNumber: 'SR-100112', contactDomain: 'cedar-checkout.test' },
    { legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' },
    { legalName: 'Maple Cart Robotics Corp', country: 'US', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' }
  ]),
  decline: Object.freeze([
    { legalName: 'Darkpool Procurement Ltd', country: 'GB', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' },
    { legalName: 'Ironveil Trading Bots LLC', country: 'US', registryNumber: 'SR-900002', contactDomain: 'ironveil-bots.test' },
    { legalName: 'Quill Commerce Agents Ltd', country: 'GB', registryNumber: 'SR-100113', contactDomain: 'quill-commerce.test' },
    { legalName: 'Nightjar Resale Agents Inc', country: 'RU', registryNumber: 'SR-900003', contactDomain: 'nightjar-resale.test' }
  ])
});
/** Benign shopping vocabulary (amounts in cents). */
export const CATEGORY_POOL = Object.freeze(['books', 'electronics', 'fashion', 'grocery', 'home', 'toys']);
export const COUNTERPARTY_POOL_SIZE = 30;
/** How easily goods of a category are sold on, in Payments' words. */
export const RESALE_CLASS = Object.freeze({ books: 'low', grocery: 'low', fashion: 'medium', home: 'medium', toys: 'medium', electronics: 'high', tickets: 'high', digital_goods: 'digital', gift_cards: 'digital' });
