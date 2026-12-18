## D-1 T-2

Kept the filters as a JSON blob in `saved_searches.filters` so S-2 passes without a schema change. The blob is read in src/search/store.ts and may need a migration later.
