# Vendored from Omentir

These files come from https://github.com/vanshyadav1408/Omentir (`src/lib/server/linkedin-own/`
and `src/lib/server/linkedin-errors.ts`), MIT licensed — see `LICENSE.omentir`. Copied 2026-12-12.

| File | Changes made for joblio |
| --- | --- |
| `transport.ts`, `endpoints.ts`, `voyager.ts`, `ids.ts`, `mappers.ts`, `web-search.ts`, `linkedin-errors.ts` | Import paths rewritten to `.js`; non-null assertions added on regex groups for `noUncheckedIndexedAccess`. No logic changed. |
| `html.ts` | Only `decodeHtml` and `textContent` from `login.ts`. The password sign-in flow is not taken. |

Not taken: password/browser sign-in, Firestore session store, proxy pool, Byteful IP buying, the
Unipile-shaped router. joblio's own code is in `src/linkedin/*.ts`.

When LinkedIn changes an internal call, `endpoints.ts` is the one place to update (see its header).
Omentir's upstream copy may already have the fix.
