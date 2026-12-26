// backend/services/seller-risk/verification/name-variants.js — names of one person that look unrelated (seller verification Task 1). Only
// what the rules of names.js cannot see: Tom and Thomas share a letter, Bob and Robert do not. Never complete; it only turns a "no"
// into "a person looks".
const groups = (text) => text.trim().split('\n').map(line => new Set(line.trim().split(' ')));

const SHORT_FORMS = groups(`
  robert roberto bob bobby beto
  alberto humberto beto
  william bill billy liam
  richard dick
  john johannes ivan hans jan ian sean vanya
  margaret margarita peggy daisy greta rita
  elizabeth elisabeth lisa liz lizzy lizzie betty betsy bess libby buffy
  edward eduardo ted teddy ned lalo
  theodore ted teddy
  henry heinrich harry hank enrique kike quique
  anthony antonio anton tony toni tono nino
  antoinette toni tony nettie
  annette nettie
  alexander alexandra aleksandr alejandro alessandro sasha sandy sandra xander lex shura
  alexey aleksei lyosha
  joseph jose josef pepe giuseppe beppe pino
  francisco francis frank paco pancho kiko
  mary maria molly polly masha
  martha patty
  patricia patty trish trisha tricia
  rebecca becky becca
  eleanor eleanora nora nell nelly nellie ellie lena
  gwendolyn wendy
  matilda tilly tillie
  ezekiel zeke
  constantine konstantin konstantinos gus dean kostas costa
  guillermo memo
  leonard lenny
  philip phillip pip
  nikolaus nicholas klaus claus
  refugio cuca cuco
  george georgy georgi georgiy zhora yegor egor yuri
  anna ann anne nancy nan hannah
  helen elena yelena ellen nell nelly lena
  eugene evgeny yevgeny gene zhenya
  dmitry dmitri mitya
  vladimir volodya
  mikhail misha
  ekaterina yekaterina catherine katya kate
  natalia natasha tasha
  anastasia nastya stacy
  galina halyna
  grigory hryhorii
  ignacio nacho
  jesus chuy
  rosario charo
  consuelo chelo
  dolores lola
  isabel chabela
  giovanni gianni vanni
  luigi gino
  salvatore toto
  gerald jerry
  geoffrey jeffrey jeff
  virginia ginny ginger
  veronica ronnie
  ahmed hamed
  olga olha
`);
const SURNAMES = groups(`
  lee li yi rhee ri lie
  park pak bak
  choi choe choy tsai cai
  chang zhang cheung teo
  chen chan tan tran
  wang wong huang hwang
  xu hsu
  zheng cheng jung chung jeong
  wu ng
  zhou chou chow
  liu lau liew
  guo kuo kwok
  yang yeung young
`);

const inOne = (list) => (a, b) => list.some(names => names.has(a) && names.has(b));
export const isShortForm = inOne(SHORT_FORMS);
export const isSurnameSpelling = inOne(SURNAMES);
