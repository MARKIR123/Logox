---
name: change-impact-analysis
description: "Use before changing anything other code, data or people depend on: a public function or type, a CLI flag, a config key, a file or wire format, a database schema, an event name"
actors: [techne, aletheia]
---

# Change Impact Analysis

Iron law: list every consumer before editing the contract. A change is finished when each consumer is updated, migrated, or deliberately left compatible, never when the definition compiles.

## 1. Name the contract
Write what exactly changes: signature, field, default, meaning, error shape, ordering, timing. Semantic changes (same type, different meaning) are the dangerous ones; name them explicitly.

## 2. Find consumers
- Code: grep the symbol and its string forms (`"fieldName"`, `'flag-name'`, snake/camel variants), re-exports, dynamic imports, reflection, registry keys, tests, fixtures, mocks.
- Data at rest: persisted files, database rows, caches, user config, saved sessions or journals written by older versions.
- Out of process: other services, CLIs or scripts calling it, CI configuration, documentation, examples, generated clients.
- People: published API docs, changelog readers, users' scripts.
Write the list with paths. If a consumer cannot be enumerated (public library, user data), treat compatibility as required unless the owner says otherwise.

## 3. Classify
For each consumer: unaffected, updated in this change, needs a migration, or must stay compatible. Decide the strategy:
- **Additive** (new optional field, new function): preferred; old consumers keep working.
- **Expand → migrate → contract**: add the new form, move consumers, remove the old form later.
- **Breaking in place**: only when every consumer is in this repository and updated in the same change, or the owner accepts the break.

## 4. Migration and rollback
- Data written by old versions: read both shapes, or migrate on load with a version marker; never crash on old data.
- Data written by the new version: can the previous release still read it if rolled back? If not, say so.
- Defaults: a changed default changes behaviour for everyone who did not set it; treat it as a breaking change.

## 5. Update and prove
Update consumers in the same change. Add a test per compatibility promise (old input still accepted, old config still read). Update docs and schema files that cite the contract. Run the suite of every consumer you touched, plus a type check.

## Report
The contract change, the consumer list with classification, the strategy, migration and rollback notes, and the tests that prove compatibility.

## Failure modes
- Grepping only the identifier and missing string-keyed uses.
- Forgetting data at rest: the code is consistent, the user's saved files are not.
- Renaming a config key without reading the old one.
- Changing semantics silently under the same name.
