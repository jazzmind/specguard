---
id: 2026-12-03-finding-category-and-cwe-classification
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Finding category and CWE classification"
affects:
  - security-and-remediation
---
# Finding category and CWE classification

## Decision

Findings must be classified by weakness class and CWE so reports and cost attribution can group by issue type. Added an optional category (class, cwe, owasp) to finding references and plan items, kept the schema at v1, kept it out of fingerprints, and tagged SARIF rules.
