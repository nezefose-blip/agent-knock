# Migration fixture

v08-source.tar.gz contains the exact v0.8 release's src/, public/, test/worker-harness.mjs and package.json, as shipped before v0.9 changes. It contains only public project source, not any installation database, config, token or live endpoint. SHA-256: 38c0093cba2bc21345d55cb91a22b1464dc8c18581cd552762311d9bab9fbffc.

The regression creates disposable credentials and storage, runs the old binary, restarts with intentionally omitted grants, upgrades to the current binary, and compares ledger/receipt/subscription state and actual signed callback delivery without re-enrollment. CI and npm test run the check on Node SQLite and real workerd.

v09-source.tar.gz contains exact v0.9 source (same source-only scope), captured before v0.10 edits. SHA-256: cf6db3a7cf4626c7468ede88370be98dd6a261bda136f98f0d3150b070832063. Both fixtures run in regression.

v10-source.tar.gz is exact v0.10 public project source (same scope), captured before v0.11 edits. SHA-256: d11cd241eb2cbd3eeec1cfa2c3a7c6d71d81b9ab1753a5baecc42053bb3f0016. All three run in CI.
v11-source.tar.gz contains the v0.11 runtime, public assets, package manifest and workerd test harness. SHA-256 e50d82d968caf324890363b0f2f21b04c252a2818c51e0ee779b785a29b46a17.

v12-source.tar.gz contains the v0.12 runtime, public assets, package manifest and workerd harness, captured before v0.13 edits. SHA-256 2693d03d56ace9e3eea8efb6ea40f4f63b807b7a2574c37054a2af2366df0674. All five source fixtures run on Node and workerd in CI.

v13-source.tar.gz is the exact v0.13 runtime, public assets, package manifest and workerd harness before v0.14 edits. SHA-256 a45e5d904ddf4aff1d4f7157b494c02070bc4aef530313f7064e986d4fbe55ae. All six historical source fixtures run on Node and workerd.

v15-source.tar.gz contains v0.15 runtime and public assets, captured before v0.16 edits. SHA-256: 515de7905b0f1fb48667ed09fdfbc0efa5ee51590c81b80cc64479a87df5b71e. Node and workerd migration regression runs from this exact runtime.
