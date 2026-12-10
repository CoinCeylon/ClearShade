/*
 * What the witnesses throw. In a module of its own, so that the error-code map can name these
 * messages without importing the witnesses or the private state.
 */
export const WITNESS_ERRORS = {
  notAMember: "This bank is not a member",
  noMemberSecret: "No member secret in private state",
  noAdminSecret: "No admin secret in private state",
  noClaimSecret: "No claim secret in private state for this key",
} as const;
