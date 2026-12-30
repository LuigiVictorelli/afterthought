**Rules**
- Every bug you find or are told about gets a GitHub issue, even one you fix right away. Add a screenshot if the bug is visual. Name the cause once you know it, and let the fix close it. Issues are public, so keep names, logins and home folder paths out.
- Report a security problem to the owner, never as an issue.
- Git ignores every file that `.gitignore` does not name. Review each new file, then list its exact path there.
- When a T3 thread settles, `scripts/clean.mjs` deletes `node_modules`, `build`, `dist` and this checkout's temporary test folders. Keep anything worth saving elsewhere. If you resume a settled thread, run `npm ci` and `npm run setup`.
- Do not overwrite or add to any prose documents.
