---
title: Mark up the PDF
---

# Mark up the PDF

Add clouds, callouts, and notes that Bluebeam and Acrobat open as normal markups.

## Add a markup

- Press <kbd>M</kbd> on what's selected, or
- hold <kbd>Shift</kbd> and drag a box on the PDF, or
- ask the AI: "cloud every door missing from the schedule".

Markups save as you add them, to a copy beside your PDF: `plans-markups.pdf`. Your original isn't changed.

## Change, move, or delete a markup

Click a markup on the PDF to select it. Then:

- <kbd>Delete</kbd> or <kbd>Backspace</kbd> removes it.
- Click it again (or press <kbd>Enter</kbd>) to change its text. <kbd>Enter</kbd> saves, <kbd>Esc</kbd> cancels.
- Drag it to move it. For a callout, dragging the text box keeps the arrow pointing at the same spot; drag the round handle on the arrow's tip to point it somewhere else.

A cloud is picked by its outline, so you can still click what's inside it. Changes save right away and show in the history, so <kbd>u</kbd> in the markups list takes them back.

## Sets

Keep markups for different purposes apart, such as QA or code review. The bar under the PDF shows the **Current PDF version**: **Original** or one of your markup sets. Pick one from its menu to see it, or press **+ New** and pick a suggested name (Code review, QA, Punch list…) or type your own. Each set is its own copy, like `plans-markups-qa.pdf`; hover the menu to see which file is showing. New markups go to the last set you picked. Each copy also records its set, its original PDF, and the original's SHA-256 in its document properties (Acrobat: File → Properties → Custom), so it can be told apart even if it's renamed.

## Undo and history

Press <kbd>m</kbd> to list the set's markups:

- <kbd>Enter</kbd> goes to one, <kbd>x</kbd> deletes it, <kbd>u</kbd> undoes.
- <kbd>h</kbd> shows the history. Pick a step to go back to it.

Markups land where the data says things are. Check them on the PDF.
