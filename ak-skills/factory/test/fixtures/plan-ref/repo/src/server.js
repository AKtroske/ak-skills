import { createServer } from 'node:http';
import { route } from './notes/routes.js';
import { createStore } from './notes/store.js';

const store = createStore();
createServer((req, res) => route(store, req, res)).listen(Number(process.env.PORT || 3000));
