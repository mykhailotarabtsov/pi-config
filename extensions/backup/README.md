# Parked extensions

Files here are **not loaded by Pi**. Extension discovery only looks at
`extensions/*.ts|*.js` and `extensions/<dir>/index.ts|index.js` (one level
deep), so a subdirectory without an `index.ts` entry point is skipped.

`permission-gate-v1.ts` is the pre-v2 gate kept for reference. It is superseded
by `extensions/permission-gate.ts`, which fixes:

- prompts for every Bash command containing `&&`, `|`, `;`, `$`, `(`, `>` or a
  backslash (892 of 1595 gated tool calls in recent session history);
- trust rules kept in memory only, so every session started with 0 rules;
- headless subagent children hard-blocked instead of sharing the policy file.

To use it again, copy it to `extensions/permission-gate.ts` and restart Pi
(`/reload` is not enough for already-patched UI/state hooks).
