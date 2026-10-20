#!/usr/bin/env node
/** Operator-only migration command. Credentials enter via stdin, never argv. */
import { ImportStore, ManagedImports, validateImport } from '../src/managedImports.js';
const action = process.argv[2];
if (!['seed', 'verify', 'activate', 'pause', 'status'].includes(action)) throw Error('Use seed, verify, activate, pause or status; JSON input via stdin.');
let text = '';
for await (const chunk of process.stdin) {
  text += chunk;
  if (text.length > 262144) throw Error('Input exceeds limit.');
}
const input = JSON.parse(text || '{}'),
  store = new ImportStore();
try {
  if (action === 'seed') {
    store.seed(input.definition, input.credentials);
    console.log(JSON.stringify({
      seeded: input.definition.id
    }));
  }
  if (action === 'status') console.log(JSON.stringify(store.all().map(({
    credentials,
    operators,
    ...row
  }) => row)));
  if (['verify', 'activate', 'pause'].includes(action)) {
    const row = store.get(input.id);
    if (!row) throw Error('Unknown import.');
    validateImport(row);
    if (action === 'verify') {
      if (!row.activated) throw Error('Approve the verified target namespace before running this definition.');
      const result = await new ManagedImports({
        store
      }).run(row.id, row.ownerWebId, {
        allowPaused: true
      });
      console.log(JSON.stringify({
        id: row.id,
        ...result
      }));
      if (result.status !== 'success') process.exitCode = 1;
    } else {
      if (row.leaseUntil > Date.now()) throw Error('Import is running.');
      if (action === 'activate' && row.state.status !== 'success') throw Error('Verify the replacement before enabling its schedule.');
      const {
        state,
        leaseUntil,
        ...definition
      } = row;
      store.db.prepare('UPDATE imports SET definition=? WHERE id=?').run(JSON.stringify({
        ...definition,
        activated: true,
        enabled: action === 'activate'
      }), row.id);
      console.log(JSON.stringify({
        id: row.id,
        enabled: action === 'activate'
      }));
    }
  }
} finally {
  store.close();
}
