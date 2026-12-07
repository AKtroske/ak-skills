// Notes kept in memory, in the order they were added.
export function createStore() {
  const notes = [];
  let next = 1;
  return {
    add(text) {
      const note = { id: next++, text, created: new Date().toISOString() };
      notes.push(note);
      return note;
    },
    get(id) {
      return notes.find((n) => n.id === id) ?? null;
    },
    list() {
      return notes.slice();
    },
  };
}
