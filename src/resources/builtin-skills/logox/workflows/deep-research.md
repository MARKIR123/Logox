---
name: deep-research
description: "Use when a question needs several sources: technology choices, API or library facts, standards, prior art, or a literature survey; plan the questions, gather sourced facts, synthesise"
actors: [logox]
---

# Research Orchestration

Iron law: every fact in the answer has a source the reader can open, and claims are graded by how directly the source supports them.

## 1. Frame the question
Write the decision the research serves, the 3-6 sub-questions that settle it, and what counts as an answer for each (a number, a yes/no with conditions, a comparison table). Name the time window: facts about libraries, prices and support change; note the date.

## 2. Choose sources by trust
Primary first: official documentation, specifications and standards, source code and changelogs, release notes, papers, licence files, vendor pricing pages. Secondary (well-known blogs, talks) only to find primary sources or for experience reports, labelled as such. Forums and AI summaries are leads, never evidence.

## 3. Dispatch the gathering
Fan out independent sub-questions: Automa runners for many quick lookups, Aletheia for a sub-question that needs judgment or reading long sources. Each brief: the sub-question, the source preference, the date, and the output format: facts with URL or file:line, a verified/unverified mark per fact, quotes for anything surprising, and what could not be found. Ask for contradictions to be reported, not resolved silently.

## 4. Verify the load-bearing facts
For facts the decision rests on, open the source yourself (or have a second gatherer confirm independently). Check the version and date the source applies to. Resolve contradictions by recency and authority, and say which source won and why.

## 5. Synthesise
Answer the decision first, then the evidence per sub-question, then uncertainties and what would change the conclusion. Keep facts and recommendations visibly separate. Put long material in a file and link it.

## Failure modes
- Starting to search before the question is framed; collecting facts nobody needs.
- Citing a secondary source for a fact the primary source states differently.
- Outdated facts presented as current.
- A synthesis that hides disagreement between sources.
