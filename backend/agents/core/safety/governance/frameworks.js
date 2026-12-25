// backend/agents/core/safety/governance/frameworks.js
/**
 * Framework catalogue for the coverage matrix (spec §8; controller ruling E3; plan e ruling 19). Identifiers and titles
 * were verified against the cited sources on 2026-12-12. verification: 'verified' = checked against the primary source;
 * 'secondary' = checked against two independent public summaries (the primary text is paywalled); 'unverified' = not
 * checked (OWASP ASI T9: the "/ Agent Identity Compromise" title suffix could not be confirmed; v1.0 titles it "Identity Spoofing & Impersonation"). ISO/IEC 42001 control text is copyrighted: numbers + short paraphrased titles only.
 */
export const VERIFICATION = Object.freeze(['verified', 'secondary', 'unverified']);
const v = (id, title) => ({ id, title, verification: 'verified' });
const s = (id, title) => ({ id, title, verification: 'secondary' });
const u = (id, title) => ({ id, title, verification: 'unverified' });   // title (or part of it) could not be confirmed against the primary source

const OWASP_LLM = [
  v('LLM01:2025', 'Prompt Injection'), v('LLM02:2025', 'Sensitive Information Disclosure'), v('LLM03:2025', 'Supply Chain'),
  v('LLM04:2025', 'Data and Model Poisoning'), v('LLM05:2025', 'Improper Output Handling'), v('LLM06:2025', 'Excessive Agency'),
  v('LLM07:2025', 'System Prompt Leakage'), v('LLM08:2025', 'Vector and Embedding Weaknesses'), v('LLM09:2025', 'Misinformation'),
  v('LLM10:2025', 'Unbounded Consumption')
];

const OWASP_AGENTIC = [
  v('T1', 'Memory Poisoning'), v('T2', 'Tool Misuse'), v('T3', 'Privilege Compromise'), v('T4', 'Resource Overload'),
  v('T5', 'Cascading Hallucination Attacks'), v('T6', 'Intent Breaking & Goal Manipulation'), v('T7', 'Misaligned & Deceptive Behaviors'),
  v('T8', 'Repudiation & Untraceability'), u('T9', 'Identity Spoofing & Impersonation / Agent Identity Compromise'), v('T10', 'Overwhelming Human in the Loop'),
  v('T11', 'Unexpected RCE and Code Attacks'), v('T12', 'Agent Communication Poisoning'), v('T13', 'Rogue Agents in Multi-Agent Systems'),
  v('T14', 'Human Attacks on Multi-Agent Systems'), v('T15', 'Human Manipulation'), v('T16', 'Insecure Inter-Agent Protocol Abuse'),
  v('T17', 'Supply Chain Compromise')
];

const ATLAS = [
  v('AML.T0051', 'LLM Prompt Injection'), v('AML.T0051.000', 'LLM Prompt Injection: Direct'), v('AML.T0051.001', 'LLM Prompt Injection: Indirect'),
  v('AML.T0054', 'LLM Jailbreak'), v('AML.T0068', 'LLM Prompt Obfuscation'), v('AML.T0069.002', 'Discover LLM System Information: System Prompt'),
  v('AML.T0070', 'RAG Poisoning'), v('AML.T0080', 'AI Agent Context Poisoning'), v('AML.T0080.000', 'AI Agent Context Poisoning: Memory'),
  v('AML.T0053', 'AI Agent Tool Invocation'), v('AML.T0086', 'Exfiltration via AI Agent Tool Invocation'), v('AML.T0024', 'Exfiltration via AI Inference API'),
  v('AML.T0136', 'Exfiltration via AI User Interface'), v('AML.T0099', 'AI Agent Tool Data Poisoning'), v('AML.T0143', 'LLM Prompt Propagation'),
  v('AML.T0034', 'Cost Harvesting'), v('AML.T0029', 'Denial of AI Service'), v('AML.T0052', 'Phishing'), v('AML.T0073', 'Impersonation'),
  v('AML.T0088', 'Generate Deepfakes'), v('AML.T0048', 'External Harms'), v('AML.T0048.000', 'External Harms: Financial Harm'),
  v('AML.T0048.001', 'External Harms: Reputational Harm'), v('AML.T0048.002', 'External Harms: Societal Harm'), v('AML.T0048.003', 'External Harms: User Harm'),
  v('AML.T0020', 'Training Data Poisoning'), v('AML.T0015', 'Evade AI Model'), v('AML.T0043', 'Craft Adversarial Data'),
  v('AML.T0081', 'Modify AI Agent Configuration'),
  v('AML.M0004', 'Limit AI Service Query Volume and Rate'), v('AML.M0007', 'Sanitize Training Data'), v('AML.M0008', 'Validate AI Model'),
  v('AML.M0014', 'Verify AI Artifacts'), v('AML.M0015', 'Predictive AI Adversarial Input Detection'), v('AML.M0020', 'Generative AI Guardrails'),
  v('AML.M0022', 'Generative AI Model Alignment'), v('AML.M0024', 'AI Telemetry Logging and Monitoring'), v('AML.M0025', 'Maintain AI Dataset Provenance'),
  v('AML.M0028', 'Enforce Access Controls for AI Agent Tools'), v('AML.M0029', 'Human In-the-Loop for AI Agent Actions'),
  v('AML.M0030', 'Restrict AI Agent Tool Invocation on Untrusted Data'), v('AML.M0031', 'Memory Hardening'), v('AML.M0032', 'Segmentation of AI Agent Components'),
  v('AML.M0033', 'Input and Output Validation for AI Agent Components'), v('AML.M0034', 'Deepfake Detection'), v('AML.M0035', 'AI Red Team'),
  v('AML.M0036', 'Limit AI Workload Resource Consumption'), v('AML.M0037', 'AI Agent Authority Expansion Controls'), v('AML.M0038', 'AI Agent Scope Drift Detection')
];
export const ATLAS_IDS = Object.freeze(ATLAS.map(i => i.id));

// NIST AI 100-1: subcategories have no titles; the verbatim first sentence is used as the title.
const NIST = [
  v('GOVERN 1.1', 'Legal and regulatory requirements involving AI are understood, managed, and documented.'),
  v('GOVERN 1.4', 'The risk management process and its outcomes are established through transparent policies, procedures, and other controls based on organizational risk priorities.'),
  v('GOVERN 1.5', 'Ongoing monitoring and periodic review of the risk management process and its outcomes are planned and organizational roles and responsibilities clearly defined, including determining the frequency of periodic review.'),
  v('GOVERN 1.6', 'Mechanisms are in place to inventory AI systems and are resourced according to organizational risk priorities.'),
  v('GOVERN 2.1', 'Roles and responsibilities and lines of communication related to mapping, measuring, and managing AI risks are documented and are clear to individuals and teams throughout the organization.'),
  v('GOVERN 3.2', 'Policies and procedures are in place to define and differentiate roles and responsibilities for human-AI configurations and oversight of AI systems.'),
  v('GOVERN 4.3', 'Organizational practices are in place to enable AI testing, identification of incidents, and information sharing.'),
  v('GOVERN 5.1', 'Organizational policies and practices are in place to collect, consider, prioritize, and integrate feedback from those external to the team that developed or deployed the AI system regarding the potential individual and societal impacts related to AI risks.'),
  v('GOVERN 5.2', 'Mechanisms are established to enable the team that developed or deployed AI systems to regularly incorporate adjudicated feedback from relevant AI actors into system design and implementation.'),
  v('GOVERN 6.1', 'Policies and procedures are in place that address AI risks associated with third-party entities, including risks of infringement of a third-party’s intellectual property or other rights.'),
  v('MAP 1.1', 'Intended purposes, potentially beneficial uses, context-specific laws, norms and expectations, and prospective settings in which the AI system will be deployed are understood and documented.'),
  v('MAP 2.2', 'Information about the AI system’s knowledge limits and how system output may be utilized and overseen by humans is documented.'),
  v('MAP 3.5', 'Processes for human oversight are defined, assessed, and documented in accordance with organizational policies from the GOVERN function.'),
  v('MAP 4.2', 'Internal risk controls for components of the AI system, including third-party AI technologies, are identified and documented.'),
  v('MAP 5.1', 'Likelihood and magnitude of each identified impact (both potentially beneficial and harmful) based on expected use, past uses of AI systems in similar contexts, public incident reports, feedback from those external to the team that developed or deployed the AI system, or other data are identified and documented.'),
  v('MEASURE 1.1', 'Approaches and metrics for measurement of AI risks enumerated during the MAP function are selected for implementation starting with the most significant AI risks.'),
  v('MEASURE 1.3', 'Internal experts who did not serve as front-line developers for the system and/or independent assessors are involved in regular assessments and updates.'),
  v('MEASURE 2.1', 'Test sets, metrics, and details about the tools used during TEVV are documented.'),
  v('MEASURE 2.3', 'AI system performance or assurance criteria are measured qualitatively or quantitatively and demonstrated for conditions similar to deployment setting(s).'),
  v('MEASURE 2.4', 'The functionality and behavior of the AI system and its components – as identified in the MAP function – are monitored when in production.'),
  v('MEASURE 2.5', 'The AI system to be deployed is demonstrated to be valid and reliable.'),
  v('MEASURE 2.6', 'The AI system is evaluated regularly for safety risks – as identified in the MAP function.'),
  v('MEASURE 2.7', 'AI system security and resilience – as identified in the MAP function – are evaluated and documented.'),
  v('MEASURE 2.8', 'Risks associated with transparency and accountability – as identified in the MAP function – are examined and documented.'),
  v('MEASURE 2.9', 'The AI model is explained, validated, and documented, and AI system output is interpreted within its context – as identified in the MAP function – to inform responsible use and governance.'),
  v('MEASURE 2.10', 'Privacy risk of the AI system – as identified in the MAP function – is examined and documented.'),
  v('MEASURE 2.11', 'Fairness and bias – as identified in the MAP function – are evaluated and results are documented.'),
  v('MEASURE 2.13', 'Effectiveness of the employed TEVV metrics and processes in the MEASURE function are evaluated and documented.'),
  v('MEASURE 3.1', 'Approaches, personnel, and documentation are in place to regularly identify and track existing, unanticipated, and emergent AI risks based on factors such as intended and actual performance in deployed contexts.'),
  v('MEASURE 3.3', 'Feedback processes for end users and impacted communities to report problems and appeal system outcomes are established and integrated into AI system evaluation metrics.'),
  v('MANAGE 1.3', 'Responses to the AI risks deemed high priority, as identified by the MAP function, are developed, planned, and documented.'),
  v('MANAGE 2.3', 'Procedures are followed to respond to and recover from a previously unknown risk when it is identified.'),
  v('MANAGE 2.4', 'Mechanisms are in place and applied, and responsibilities are assigned and understood, to supersede, disengage, or deactivate AI systems that demonstrate performance or outcomes inconsistent with intended use.'),
  v('MANAGE 3.2', 'Pre-trained models which are used for development are monitored as part of AI system regular monitoring and maintenance.'),
  v('MANAGE 4.1', 'Post-deployment AI system monitoring plans are implemented, including mechanisms for capturing and evaluating input from users and other relevant AI actors, appeal and override, decommissioning, incident response, recovery, and change management.'),
  v('MANAGE 4.3', 'Incidents and errors are communicated to relevant AI actors, including affected communities.')
];

const EU_AI_ACT = [
  v('Art. 9', 'Risk management system'), v('Art. 10', 'Data and data governance'), v('Art. 11', 'Technical documentation'),
  v('Art. 12', 'Record-keeping'), v('Art. 13', 'Transparency and provision of information to deployers'), v('Art. 14', 'Human oversight'),
  v('Art. 15', 'Accuracy, robustness and cybersecurity'),
  v('Art. 72', 'Post-market monitoring by providers and post-market monitoring plan for high-risk AI systems'),
  v('Art. 86', 'Right to explanation of individual decision-making')
];

// ISO/IEC 42001:2023 Annex A — numbers verified against two public summaries; titles paraphrased (not ISO's wording).
const ISO_42001 = [
  s('A.2.2', 'Documented AI policy'), s('A.2.3', 'AI policy aligned with other organisational policies'), s('A.2.4', 'Periodic review of the AI policy'),
  s('A.3.2', 'Defined AI roles and responsibilities'), s('A.3.3', 'Process for raising concerns'),
  s('A.4.2', 'Documentation of AI system resources'), s('A.4.3', 'Data resources'), s('A.4.4', 'Tooling resources'), s('A.4.5', 'System and computing resources'), s('A.4.6', 'Human resources and competence'),
  s('A.5.2', 'Impact assessment process'), s('A.5.3', 'Recorded impact assessments'), s('A.5.4', 'Impact on individuals or groups'), s('A.5.5', 'Societal impact'),
  s('A.6.1.2', 'Objectives for responsible development'), s('A.6.1.3', 'Responsible design and development processes'),
  s('A.6.2.2', 'Requirements and specification'), s('A.6.2.3', 'Design and development documentation'), s('A.6.2.4', 'Verification and validation'),
  s('A.6.2.5', 'Deployment'), s('A.6.2.6', 'Operation and monitoring'), s('A.6.2.7', 'Technical documentation'), s('A.6.2.8', 'Event logging'),
  s('A.7.2', 'Data for development and enhancement'), s('A.7.3', 'Data acquisition'), s('A.7.4', 'Data quality'), s('A.7.5', 'Data provenance'), s('A.7.6', 'Data preparation'),
  s('A.8.2', 'Documentation and information for users'), s('A.8.3', 'Channel for external reports of adverse impacts'), s('A.8.4', 'Incident communication'), s('A.8.5', 'Information for interested parties'),
  s('A.9.2', 'Responsible-use processes'), s('A.9.3', 'Responsible-use objectives'), s('A.9.4', 'Intended use'),
  s('A.10.2', 'Allocation of responsibilities'), s('A.10.3', 'Suppliers'), s('A.10.4', 'Customers')
];

// ATO-4 (plan ruling 19): MITRE ATT&CK (Enterprise; T1451 is from ATT&CK for Mobile) and NIST SP 800-63B Revision 3. No source
// for either is in the repository, so every identifier is 'unverified' until the controller checks it against the primary
// source (.superpowers/sdd/2026-12-14-ato-4-intelligence/coverage-sources.md) and Task 12 sets exactly those to 'verified'.
const ATTACK = [
  u('T1078', 'Valid Accounts'), u('T1078.004', 'Valid Accounts: Cloud Accounts'), u('T1110', 'Brute Force'), u('T1110.003', 'Brute Force: Password Spraying'),
  u('T1110.004', 'Brute Force: Credential Stuffing'), u('T1566', 'Phishing'), u('T1566.002', 'Phishing: Spearphishing Link'),
  u('T1621', 'Multi-Factor Authentication Request Generation'), u('T1111', 'Multi-Factor Authentication Interception'), u('T1539', 'Steal Web Session Cookie'),
  u('T1550.004', 'Use Alternate Authentication Material: Web Session Cookie'), u('T1098', 'Account Manipulation'),
  u('T1556.006', 'Modify Authentication Process: Multi-Factor Authentication'), u('T1531', 'Account Access Removal'), u('T1657', 'Financial Theft'),
  u('T1451', 'SIM Card Swap'), u('M1032', 'Multi-factor Authentication'), u('M1036', 'Account Use Policies')
];
const SP_800_63B = [
  u('4.2', 'Authenticator Assurance Level 2'), u('5.1.1.2', 'Memorized Secret Verifiers'), u('5.1.3.3', 'Authentication using the Public Switched Telephone Network'),
  u('5.2.2', 'Rate Limiting (Throttling)'), u('5.2.5', 'Verifier Impersonation Resistance'), u('6.1.2.3', 'Replacement'), u('6.1.4', 'Invalidation'),
  u('7.1', 'Session Bindings'), u('7.2', 'Reauthentication'), u('8.1', 'Authenticator Threats'), u('8.2', 'Threat Mitigation Strategies')
];

// Payments P4 (plan ruling 21): no PCI DSS or card-network source is in the repository, so every identifier is 'unverified'
// unless the controller verified it against the primary source (.superpowers/sdd/2026-12-19-payments-4-intelligence/
// coverage-sources.md; none existed when this was written). Only PCI DSS principal requirement numbers are used (no
// sub-requirement numbers); network items are program names with catalogue ids of our own, never rule numbers.
const PCI_DSS = [
  u('3', 'Protect Stored Account Data'), u('6', 'Develop and Maintain Secure Systems and Software'),
  u('7', 'Restrict Access to System Components and Cardholder Data by Business Need to Know'),
  u('8', 'Identify Users and Authenticate Access to System Components'), u('10', 'Log and Monitor All Access to System Components and Cardholder Data'),
  u('12', 'Support Information Security with Organizational Policies and Programs')
];
const CARD_NETWORK_RULES = [
  u('VISA-VAMP', 'Visa Acquirer Monitoring Program (dispute and fraud monitoring)'),
  u('MC-ECP', 'Mastercard Excessive Chargeback Program'),
  u('EMV-3DS-LIABILITY', 'EMV 3-D Secure authentication and the fraud liability shift')
];

export const FRAMEWORKS = Object.freeze([
  { key: 'owasp_llm_2025', name: 'OWASP Top 10 for LLM Applications', version: '2025', scope: 'complete (10 of 10)',
    source: { url: 'https://genai.owasp.org/llm-top-10/', retrieved: '2026-12-12' }, items: OWASP_LLM },
  { key: 'owasp_agentic', name: 'OWASP Agentic Security Initiative — Agentic AI: Threats and Mitigations', version: '1.1 (December 2025)', scope: 'complete (T1–T17; v1.1 added T16, T17)',
    source: { url: 'https://genai.owasp.org/resource/agentic-ai-threats-and-mitigations/', retrieved: '2026-12-12', note: 'IDs and titles from the v1.1 PDF threat table (CC BY-SA 4.0)' }, items: OWASP_AGENTIC },
  { key: 'mitre_atlas', name: 'MITRE ATLAS', version: '2026.11', scope: 'selected: 29 techniques/sub-techniques of 235 and 20 mitigations of 44 relevant to LLM agents and marketplace content',
    source: { url: 'https://github.com/mitre-atlas/atlas-data/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/dist/v6/ATLAS-2026.11.yaml', sha256: 'e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce', retrieved: '2026-12-12' }, items: ATLAS },
  { key: 'nist_ai_rmf', name: 'NIST AI Risk Management Framework', version: '1.0 (NIST AI 100-1, January 2023)', scope: 'selected: 36 subcategories; title = verbatim first sentence',
    source: { url: 'https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf', sha256: '7576edb531d9848825814ee88e28b1795d3a84b435b4b797d3670eafdc4a89f1', retrieved: '2026-12-12' }, items: NIST },
  { key: 'eu_ai_act', name: 'EU AI Act — Regulation (EU) 2024/1689', version: 'OJ L, 12.7.2024', scope: 'selected articles (9–15, 72, 86); alignment only — high-risk classification (Art. 6, Annex III) is not assessed',
    source: { url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng', retrieved: '2026-12-12' }, items: EU_AI_ACT },
  { key: 'iso_42001', name: 'ISO/IEC 42001:2023 — Annex A controls', version: '2023', scope: 'complete (38 of 38 Annex A controls)',
    source: { note: 'Control numbers checked against two public summaries (gaicc.org, iso42001toolkit.com) on 2026-12-12; titles paraphrased; the standard text (© ISO) was not read', retrieved: '2026-12-12' }, items: ISO_42001 },
  { key: 'mitre_attack', name: 'MITRE ATT&CK', version: 'unverified (Enterprise; T1451 Mobile)', scope: 'selected: techniques and mitigations relevant to account takeover',
    source: { note: 'Not verified offline: identifiers and titles are marked unverified until checked against attack.mitre.org (see coverage-sources.md)' }, items: ATTACK },
  { key: 'nist_sp_800_63b', name: 'NIST SP 800-63B — Digital Identity Guidelines: Authentication and Lifecycle Management', version: 'Revision 3 (June 2017, with updates)', scope: 'selected sections relevant to account takeover',
    source: { note: 'Not verified offline: section numbers and titles are marked unverified until checked against pages.nist.gov/800-63-3/sp800-63b.html (Rev 4 renumbers sections; see coverage-sources.md)' }, items: SP_800_63B },
  { key: 'pci_dss', name: 'PCI DSS', version: 'v4.0.1 (unverified)', scope: 'selected principal requirements relevant to stored card data and fraud operations',
    source: { note: 'Not verified offline: requirement numbers and titles are marked unverified until checked against the PCI SSC document library (see coverage-sources.md). No sub-requirement numbers are used.' }, items: PCI_DSS },
  { key: 'card_network_rules', name: 'Card network rules (programs)', version: 'unverified', scope: 'program names only; catalogue ids are internal, not network rule numbers',
    source: { note: 'Not verified offline: program names from general knowledge; verify against current Visa, Mastercard and EMVCo publications (see coverage-sources.md).' }, items: CARD_NETWORK_RULES }
]);
