// backend/shared/common/seller-view.js — a stored seller as the agents may see it. A row can carry `honestAssessment` and `linkAssessment`
// (seller-risk), which are recorded beside the decisions of the agents and must not enter them.
const RECORDED_ONLY = ['honestAssessment', 'linkAssessment'];

/** The seller without the two assessments; the same object when it has none. */
export function withoutHonestAssessment(seller) {
  if (seller === null || typeof seller !== 'object' || !RECORDED_ONLY.some(f => Object.hasOwn(seller, f))) return seller;
  return Object.fromEntries(Object.entries(seller).filter(([field]) => !RECORDED_ONLY.includes(field)));
}

/** The seller for an answer to a client: without the links, which name other sellers. Those are for the honest-assessment view only. */
export function withoutLinkAssessment(seller) {
  if (seller === null || typeof seller !== 'object') return seller;
  const { linkAssessment: _links, ...rest } = seller;
  return rest;
}

/** `withoutHonestAssessment` for a row of a query, whatever the column with the seller is called. */
export function rowWithoutHonestAssessment(row) {
  if (row === null || typeof row !== 'object') return row;
  return Object.fromEntries(Object.entries(withoutHonestAssessment(row)).map(([column, value]) => [column, withoutHonestAssessment(value)]));
}
