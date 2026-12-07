# propose

Submit the finished plan for the user's review, in or out of plan mode.

## Use instead of
- asking for plan approval in prose → propose

## Examples
```js
propose({ title: "add-cache" })
propose({ title: "add-cache", plan: "# Plan\n\n## Steps\n- [ ] ..." })
```
The reply names the plan file and its directory, so a later edit goes to the same file. The user approves, revises, or edits it, and the approved plan's `## Steps` becomes the todo list.

## Errors
- With no plan text, the file must already exist in the session's plan directory; a call before it does names that directory.

## Related
todo, questionnaire
