---
id: 2026-12-03-importnote-lowers-the-candidate-s-certif
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "importNote lowers the candidate's certified summary and demotes local-header candidates even when verified (third review of request #49)"
affects:
  - proof-store
---
# importNote lowers the candidate's certified summary and demotes local-header candidates even when verified (third review of request #49)

## Decision

An unverified candidate's statement summary is lowered from certified to provisional so a laptop's level never rides into a note under CI's header; the summary that ci run publishes is that lowered one. A candidate whose header event is local is always demoted, even if marked verified.
