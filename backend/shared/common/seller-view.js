// backend/shared/common/seller-view.js — a stored seller as the agents may see it. A row can carry `honestAssessment` (seller-risk),
// which is recorded beside the decisions of the agents and must not enter them.

/** The seller without the field; the same object when it has none. */
export function withoutHonestAssessment(seller) {
  if (seller === null || typeof seller !== 'object' || !Object.hasOwn(seller, 'honestAssessment')) return seller;
  const { honestAssessment: _honestAssessment, ...rest } = seller;
  return rest;
}

/** The same for a row of a query, whatever the column with the seller is called. */
export function rowWithoutHonestAssessment(row) {
  if (row === null || typeof row !== 'object') return row;
  return Object.fromEntries(Object.entries(withoutHonestAssessment(row)).map(([column, value]) => [column, withoutHonestAssessment(value)]));
}
