---
"sessionpipe-skills": patch
"sessionpipe": patch
---

Read SKILL.md frontmatter values that span several lines as YAML does: a plain or quoted description continued on indented lines, or starting on the line after its key, is folded into one value instead of being cut at the first line, and an `allowed-tools:` block list (indented or not) is read as its items joined with ", " instead of as empty. None of these are reported as problems any more.
