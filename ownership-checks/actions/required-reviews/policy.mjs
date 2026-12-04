export { isUserHandle, missingApprovals, ownerName, resolveRequiredTeams } from '../../scripts/owners.mjs';

export function collectApprovers(reviews) {
  const states = new Map();
  for (const review of reviews.toSorted((left, right) => new Date(left.submitted_at ?? 0) - new Date(right.submitted_at ?? 0))) {
    if (review.user?.login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      states.set(review.user.login.toLowerCase(), review.state);
    }
  }
  return [...states].filter(([, state]) => state === 'APPROVED').map(([login]) => login);
}
