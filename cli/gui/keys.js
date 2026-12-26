// The keyboard shortcuts, as the help overlay lists them. app.js handles them.

/** @type {[string, [string, string][]][]} */
export const SHORTCUTS = [
  [
    "Move around",
    [
      ["↑ ↓  or  j k", "move in the list"],
      ["Enter  or  →", "open"],
      ["←  or  Backspace", "go back to where you just were"],
      ["u", "go up a level"],
      ["1 2 3 …", "pick a row by its number"],
      ["/", "find a sheet by number or title; ↓ goes into the matches, Esc shows all"],
      ["s", "show or hide the other drawing sets in this folder"],
      ["Space  or  x", "in the drawing sets: pick two to compare (the first is A, the older)"],
      ["Tab", "switch between the sheet list, the contents, and the PDF"],
      ["Home  End  PgUp  PgDn", "jump in the list"],
    ],
  ],
  [
    "PDF",
    [
      ["z", "zoom to what's selected"],
      ["f  or  0", "fit the page"],
      ["+  −", "zoom in or out"],
      ["Shift + arrows", "pan (plain arrows when the PDF has focus)"],
      ["wheel, drag, double-click", "zoom, pan, zoom in"],
      ["click a box", "open it"],
      ["click a markup", "select it; click again or Enter to change its text, Delete or Backspace to remove it"],
      ["Shift + drag", "mark up an area"],
    ],
  ],
  [
    "AI and markups",
    [
      ["a  or  @", "go to the chat; then just type your question about what's on screen"],
      ["t  or  Ctrl+T", "start another chat"],
      ["r", "past chats of this set: pick one to carry on"],
      ["[  ]", "switch chats (also in the chat until you type)"],
      ["↑  ↓", "in the chat: ↑ leaves the input to scroll the answers, ↓ at the end goes back in"],
      ["Alt + ↑ ↓", "bring back a question you sent (while typing)"],
      ["Delete", "close the chat you're in (in the chat)"],
      ["c", "show or hide the chat"],
      ["Esc", "stop an answer, stop typing, then leave the chat"],
      ["M", "mark up what's selected"],
      ["m", "markups: go to, undo, delete"],
    ],
  ],
  [
    "Comparing two sets",
    [
      ["↑ ↓", "move through the changes and sheets"],
      ["[  ]", "previous or next change"],
      ["o", "side by side or overlaid (red only in A, blue only in B)"],
      ["l", "lock the two sides together, or let each pan and zoom on its own"],
      ["p", "compare the two sheets shown, as versions of each other"],
      ["z  or  Enter", "zoom to the change"],
      ["M", "cloud the change on B's copy, or take its cloud off"],
      ["a  c  t  r", "the AI chat, as elsewhere: it sees the comparison"],
      ["Esc", "close the comparison"],
    ],
  ],
  [
    "Other",
    [
      ["Ctrl+C  or  ⌘C", "copy the open note, or the open table (pastes into Excel as cells)"],
      ["d", "show ids and coordinates"],
      ["o", "open another drawing set or folder"],
      [",", "Settings: AI models and API credentials"],
      ["?", "this list"],
      ["q", "quit"],
    ],
  ],
];

/** The short hints along the bottom, for where the focus is. */
export const HINTS = {
  sheets: [["↑↓", "move"], ["Enter", "open"], ["/", "find"], ["s", "sets"], ["a", "ask AI"], ["?", "keys"]],
  sets: [["↑↓", "move"], ["Enter", "open this set"], ["Space", "pick to compare"], ["Esc", "back to the sheets"], ["s", "hide"]],
  compareSets: [["↑↓", "move"], ["Enter", "compare"], ["Space", "pick or unpick"], ["Esc", "clear picks"]],
  compare: [["↑↓", "changes"], ["[ ]", "prev / next change"], ["M", "cloud on B"], ["a", "ask AI"], ["o", "overlay"], ["l", "lock"], ["z", "zoom to it"], ["Esc", "close compare"], ["?", "keys"]],
  main: [["↑↓", "move"], ["Enter", "open"], ["←", "back"], ["u", "up"], ["z", "zoom to it"], ["a", "ask AI"], ["?", "keys"]],
  markup: [["Drag", "move"], ["Delete", "remove markup"], ["Enter  or  click", "edit text"], ["Esc", "deselect"], ["Tab", "back to lists"]],
  pdf: [["arrows", "pan"], ["+ −", "zoom"], ["f", "fit"], ["z", "zoom to selection"], ["Tab", "back to lists"], ["?", "keys"]],
  chat: [["type", "ask"], ["[ ]", "switch chats"], ["Ctrl+T", "new chat"], ["Delete", "close chat"], ["↑", "scroll"], ["↓", "scroll, then type"], ["Esc", "leave"]],
  chatInput: [["Enter", "send"], ["Shift+Enter", "new line"], ["Tab", "complete @model"], ["↑", "scroll answers"], ["Ctrl+T", "new chat"], ["Esc", "stop / stop typing"]],
};

/** True when a key press is typing into a field rather than a shortcut. */
export function typing(/** @type {KeyboardEvent} */ e) {
  const t = /** @type {HTMLElement | null} */ (e.target);
  if (!t) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}
