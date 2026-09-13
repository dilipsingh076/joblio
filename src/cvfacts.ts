/**
 * The tracker's door to the CV-reading logic, which now lives in shared/ so the web app
 * reaches the same conclusions from the same code. Nothing here is Node-specific, so this
 * file is only a re-export — but the ~20 modules that import "./cvfacts.js" keep working,
 * and the alternative was editing every one of them to prove the same point.
 */
export * from "../shared/cvfacts.js";
