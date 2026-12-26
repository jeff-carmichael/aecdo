---
title: Use the app
---

# Use the app

Sheets on the left, contents in the middle, the PDF on the right. Drag the line between two panels to resize them, or double-click it for the default width; the app remembers the sizes.

## Open a drawing set

Open **aecdo** from the Start menu, Applications, or your app menu. The home screen lists the drawing sets in your folder and the ones you used recently. **Open another folder…** (<kbd>o</kbd>) picks a different folder.

Notes and spreadsheets the [AI](assistant.md) writes go in this folder.

A folder can hold several sets. Each `.jsonld` with a PDF of the same name (`house.jsonld` and `house.pdf`) is listed above the sheets under **Drawing sets**, folded to the open one's name. Press <kbd>s</kbd> (or click) to show them, pick one, and press <kbd>Enter</kbd>; <kbd>s</kbd> folds the list again. One set is open at a time. Each set keeps its own [chats](assistant.md#chats), so switching shows that set's past chats.

## Move around

Open a sheet, then a drawing, a layer, an item. What you pick is outlined on the PDF. Press <kbd>?</kbd> for every key.

| Key | Does |
| --- | --- |
| <kbd>↑</kbd> <kbd>↓</kbd> | Move |
| <kbd>Enter</kbd> | Open |
| <kbd>←</kbd> | Back |
| <kbd>/</kbd> | Find a sheet (<kbd>↓</kbd> goes into the matches, <kbd>Esc</kbd> shows all) |
| <kbd>s</kbd> | Show or hide the other drawing sets |
| <kbd>Space</kbd> | In the drawing sets: pick two to [compare](#compare-two-sets) |
| <kbd>z</kbd> / <kbd>f</kbd> | Zoom to selection / fit page |
| <kbd>a</kbd> | Ask the AI |
| <kbd>M</kbd> / <kbd>m</kbd> | Mark up / list markups |
| <kbd>Ctrl</kbd>+<kbd>C</kbd> (<kbd>⌘</kbd><kbd>C</kbd>) | Copy the open note or table |
| <kbd>o</kbd> | Open another set |
| <kbd>,</kbd> | Settings |

The mouse works too. Click a box on the PDF to open it. Click a [markup](markups.md#change-move-or-delete-a-markup) to select it, then drag it to move it, press <kbd>Delete</kbd> to remove it, or click it again to change its text.

An open note or table has a **Copy** button. A table copies as cells, so it pastes straight into Excel or Google Sheets.

Links under **Links to other drawings** and **Related** jump to sections, details, and schedules. <kbd>←</kbd> brings you back.

## Compare two sets

Compare two versions of a set, such as two revisions. Show the **Drawing sets** (<kbd>s</kbd>), tick the box beside each of the two sets (or press <kbd>Space</kbd> on each), and press **Compare** (<kbd>Enter</kbd>). The first one you tick is **A**, the older one; **⇄** swaps them.

Sheets are paired by number, then by title. The left panel lists what changed on each sheet, such as "Kitchen: dimensions 10'-0" × 11'-0" → 11'-6" × 11'-0"", followed by the sheets only one set has and the sheets with no changes. Pick a change to see both PDFs side by side at that spot.

- **Locked together** moves both sides as one when you pan and zoom. Turn it off (<kbd>l</kbd>) to move each side on its own.
- **Overlay** (<kbd>o</kbd>) draws one page over the other: red is only in A, blue is only in B, black is in both. It catches linework the data doesn't describe.
- **Cloud it on B** (<kbd>M</kbd>) puts a revision cloud around the change on a copy of B's PDF, in its **Revisions** [markup set](markups.md). Press it again to take the cloud off.
- **Compare these two sheets** (<kbd>p</kbd>) treats the two sheets shown as versions of each other, for a sheet that was renumbered and renamed. Pick any sheet for each side from the menu above it.

The [AI chat](assistant.md) (<kbd>a</kbd>) sees the comparison too, so you can ask "does this change affect the door schedule?" or "cloud every moved door".

If the sets don't share any sheets, both open side by side so you can pick a sheet on each. <kbd>[</kbd> <kbd>]</kbd> step through the changes, and <kbd>Esc</kbd> closes the comparison. Changes come from the drawing data, so an item read a little differently in each set can show as a change.

## The PDF

Keep the PDF beside the set with the same name: `plans.pdf` next to `plans.jsonld`. If the app can't find it, pick it from the list in the PDF pane.

## Light and dark

Click the moon or sun at the top right. **Settings → Look** sets it to follow your computer.

## Turning PDFs into drawing sets

Coming soon, through [DrawingBot](https://aecdrawingbot.com). For now, aecdo opens sets made by any tool.
