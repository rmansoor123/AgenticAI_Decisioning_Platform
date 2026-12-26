// backend/services/seller-risk/simulator/catalog.js — word lists, number formats and rates of the seller simulator (plan S1
// Task 4). Everything is invented: surnames, streets, banks and business words are made up, e-mail domains end in .example, phone
// numbers come from ranges kept free for fiction, internet addresses from the range for benchmarks (198.18.0.0/15), and bank codes
// begin with 99, 099 or ZZZZ (the US gives out no number that begins with 99; for the other countries this is not checked). Countries without a phone range for fiction use North American 555-01xx numbers.
// SHARES and RATES ARE ASSUMPTIONS, chosen so that checks help but fail in both directions. They are not findings about real
// sellers or real providers, and a result measured with them says nothing about either.

export const FRAUD_KINDS = Object.freeze(['stolen_identity', 'synthetic_identity', 'shell_company', 'foreign_bank_account', 'returning_banned', 'sanctioned_front']);
export const LOOKALIKE_KINDS = Object.freeze(['new_sole_trader', 'unusual_document', 'name_changed', 'family_address', 'shared_office', 'typing_error']);

const list = (text) => Object.freeze(text.split(',').map(s => s.trim()));

export const CATEGORIES = list('Electronics, Fashion, Home & Garden, Sports & Outdoors, Automotive, Health & Beauty, Toys & Games, Books & Media, Food & Beverage, Jewelry, Gift Cards, Tickets, Digital Products, Services, Other');
/** One list for all countries, so that a name never hints at a country. */
export const FIRST_NAMES = list('Maria, Sarah, Hans, Yuki, Adebayo, Emily, James, Liam, Marco, Wei, Ana, Sophie, Priya, Andrei, Thabo, Carlos, Fatima, Alexei, Ahmed, Lucia, Amara, Noah, Ingrid, Mateo, Leila, Kofi, Hana, Pavel, Zanele, Omar, Elena, Ravi');
export const SURNAMES = list('Brellow, Tanvik, Osterlind, Marrowby, Quennick, Dalvero, Ishikado, Okantu, Fennimar, Velasko, Harquin, Lindovar, Pashwani, Corvelle, Umbeki, Stanrick, Zellano, Rahimov-Tay, Wexmoor, Jorrind, Kallimo, Nduvane, Trescott, Balvani, Eskerby, Montrelle, Adewunde, Yamorita, Grisholt, Solvanto, Parnaby, Chenwick');
/** Only on the sanctions list of a run; no seller is ever called like this. */
export const SANCTIONED_NAMES = list('Orvane Telluk, Bastimar Drosk, Ilvena Karthune, Sorrel Vantrosk, Maduin Everask, Quillon Zharve, Tamsir Oldreck, Nerissa Vollmark');

export const BUSINESS_FIRST = list('Amber, Birch, Cobalt, Copper, Coral, Dapple, Ember, Fable, Garnet, Harbour, Hazel, Indigo, Juniper, Kestrel, Lantern, Maple, Nimbus, Olive, Pebble, Quartz, Russet, Saffron, Thistle, Willow');
export const BUSINESS_SECOND = list('Arrow, Basket, Bridge, Corner, Crate, Field, Finch, Forge, Grove, Lane, Ledger, Loom, Market, Meadow, Orchard, Parcel, Pier, Shelf, Spoke, Stone, Thread, Trail, Wagon, Wharf');
export const COMPANY_ENDINGS = list('Trading Ltd, Goods Ltd, Supply Co, Group Ltd');
export const TRADER_ENDINGS = list('Shop, Studio, Goods, Store, Supplies');
export const STREETS = list('Quillberry Lane, Marrowgate Road, Tinsel Street, Oldfern Avenue, Pepperwick Way, Saltmarsh Row, Candlewood Drive, Brackenby Street');
export const BANKS = list('First Example Bank, Northgate Sample Bank, Lakeside Test Savings, Union of Examples, Meridian Sample Bank, Harbour Test Bank, Example Mutual, Citywide Sample Savings');
export const MAIL_DOMAINS = list('mail.example, inbox.example, post.example, webmail.example');
export const MAILBOXES = list('info, shop, sales, hello');

/** In a format # is a digit and @ a letter; everything else stays as it is. */
const NORTH_AMERICA = list('+1-212-555-01##, +1-303-555-01##, +1-312-555-01##, +1-404-555-01##, +1-415-555-01##, +1-503-555-01##, +1-604-555-01##, +1-617-555-01##, +1-702-555-01##, +1-816-555-01##, +1-902-555-01##, +1-919-555-01##');
const country = (code, cities, passport, licence, nationalId, bankCode, phones = NORTH_AMERICA) =>
  Object.freeze({ code, cities: list(cities), documents: Object.freeze({ PASSPORT: passport, DRIVERS_LICENSE: licence, NATIONAL_ID: nationalId }), bankCode, phones });
export const COUNTRIES = Object.freeze([
  country('US', 'Portland, Denver, Austin', '@########', '@#######', '#########', '99#######'),
  country('UK', 'Bristol, Leeds, Cardiff', '#########', '@@@@@######@@##', '@@######', '99####', list('+44-20-7946-0###, +44-113-496-0###, +44-161-496-0###, +44-117-496-0###')),
  country('CA', 'Toronto, Calgary, Halifax', '@@######', '@####-#####', '###-###', '099######'),
  country('DE', 'Stuttgart, Hamburg, Leipzig', 'C########', '@##########', 'L########', '99######', list('+49-30-23125-###, +49-40-66969-###, +49-89-99998-###')),
  country('FR', 'Lyon, Nantes, Lille', '##@@#####', '############', '##########', '99########', list('+33-1-99-00-##-##')),
  country('AU', 'Sydney, Perth, Hobart', 'P@#######', '########', '##########', '99####', list('+61-2-5550-####')),
  country('IN', 'Pune, Kochi, Jaipur', '@#######', '@@#############', '############', 'ZZZZ099####'),
  country('NG', 'Lagos, Ibadan, Enugu', '@########', '@@@#####@@##', '###########', '99####'),
  country('BR', 'Recife, Curitiba, Santos', '@@######', '###########', '##.###.###', '99#####'),
  country('MX', 'Puebla, Merida, Toluca', '@########', '@@@######', '@@@@######', '99####'),
  country('JP', 'Osaka, Sendai, Nagoya', '@@#######', '############', '@@########@@##', '99#####'),
  country('ZA', 'Durban, Pretoria, Paarl', '@########', '########@@##', '#############', '99####'),
]);
export const DOCUMENT_TYPES = Object.freeze(['PASSPORT', 'DRIVERS_LICENSE', 'NATIONAL_ID']);

/** ASSUMPTIONS about who applies. Those marked * only keep a field from telling the classes apart. */
export const SHARES = Object.freeze({
  perKind: Object.freeze([0.02, 0.035]),        // of all sellers, for each of the 12 kinds; returning_banned needs two sellers each
  company: Object.freeze({ honest: 0.7, fraud: 0.62 }),               // * a shell is always a company, a new sole trader never
  foreignDocument: Object.freeze({ honest: 0.04, fraud: 0.073 }),     // * the lookalike unusual_document always has one
  ownDomain: 0.55, websiteWithoutOwnMail: 0.3,
  noSuchAddress: Object.freeze({ honest: 0.02, fraud: 0.08 }),
  poorCredit: Object.freeze({ honest: 0.05, fraud: 0.1 }),
  noCreditHistory: Object.freeze({ others: 0.05, new_sole_trader: 0.7, synthetic_identity: 0.6 }),
  email: Object.freeze({ honest: Object.freeze({ undeliverable: 0.01, suspicious: 0.03 }), fraud: Object.freeze({ undeliverable: 0.03, suspicious: 0.12 }) }),
  network: Object.freeze({ honest: Object.freeze({ anonymous: 0.06, hosting: 0.02 }), fraud: Object.freeze({ anonymous: 0.2, hosting: 0.08 }) }),
  shellRegister: Object.freeze([Object.freeze(['inactive', 0.4]), Object.freeze(['not_found', 0.3]), Object.freeze(['active', 0.3])]),  // active: bought ready-made
  alsoShared: 0.35,                             // each further thing that a family, an office or a returning seller shares
});

/** ASSUMPTIONS about the simulated provider: the chance of each answer. */
export const RATES = Object.freeze({
  outage: 0.04,                                 // per seller and check: unknown / unavailable
  falseAlarm: 0.01,                             // contradicted without any cause, in every check that decides
  identity: Object.freeze({ inventedCaught: 0.65, wrongPersonCaught: 0.12, foreignNotSupported: 0.25, foreignContradicted: 0.3, earlierNameContradicted: 0.3 }),
  bank: Object.freeze({ wrongOwnerCaught: 0.6, earlierNameContradicted: 0.35 }),
  mistypedContradicted: 0.8,                    // the check that reads the mistyped number
  business: Object.freeze({ inactiveCaught: 0.9, notFoundContradicted: 0.6 }),
  sanctions: Object.freeze({ hiddenOwnerFound: 0.4 }),
  fraudLists: Object.freeze({ returnFound: 0.6 }),
  address: Object.freeze({ missingFound: 0.6 }),
});
