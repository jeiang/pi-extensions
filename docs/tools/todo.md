# todo

The progress list the user sees: an approved plan's checklist, or the session's todo.md.

## Use instead of
- progress reported only in prose → todo add and toggle

## Examples
```js
await tools.todo({ action: "add", text: "deploy system", steps: ["create module", "wire module"] });
await tools.todo({ action: "add", id: "1", text: "configure secrets" });
await tools.todo({ action: "toggle", id: "1a" });
```

## Shape
- A step's id is its place in the list: 1, 2, … A step written indented under one is grouped into it: 1a, 1b, …
- A group is done once its steps are. Toggling a group marks its steps; checking the last open step checks the group, and unchecking one opens it.
- The user sees the row as a card: `3/8 done` in the head, each group with its own count, done steps greyed and struck, and the step the list is at in the accent. A done group folds to its header until the row is expanded.

## Errors
- toggle needs an id from list.
- add with id needs a step to add under.

## Related
propose, goal
