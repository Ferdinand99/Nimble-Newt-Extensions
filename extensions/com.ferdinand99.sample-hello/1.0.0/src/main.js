// Sample extension for the Nimble Newt catalogue. It reads the selection (editor.read) and shows a message (ui).
nimble.commands.register("selectionSize", async () => {
  const { text } = await nimble.editor.getSelection();
  const lines = text === "" ? 0 : text.split("\n").length;
  await nimble.ui.message(`${text.length} characters on ${lines} lines are selected.`);
});
