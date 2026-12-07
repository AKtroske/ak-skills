// GET /notes lists the notes; POST /notes adds one from a JSON body {"text": "..."}.
export function route(store, req, res) {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/notes') return send(200, store.list());
  if (req.method === 'POST' && req.url === '/notes') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { text } = JSON.parse(raw || '{}');
      if (typeof text !== 'string' || !text.trim()) return send(400, { error: 'text is required' });
      return send(201, store.add(text));
    });
    return undefined;
  }
  return send(404, { error: 'not found' });
}
