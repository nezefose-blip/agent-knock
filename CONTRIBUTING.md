# Contributing

Use Node.js 24+. Run npm test and npm run demo before submitting a PR. Prefer deterministic fixtures and simulated callbacks; never use someone else's live agent credentials or callbacks without authorization.

Preserve independent work and delivery state machines, transaction boundaries, identity/ACL checks, bounded delegation, standard webhook signatures and stable event IDs. Add regression tests for bug fixes. Mark provider behavior as verified only after a real compatible-client test.
