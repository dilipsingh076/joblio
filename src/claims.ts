/**
 * The tracker's door to the claim rules, which now live in shared/ so the web app enforces
 * exactly the same ones. See shared/README.md for why one implementation rather than two.
 */
export * from "../shared/claims.js";
