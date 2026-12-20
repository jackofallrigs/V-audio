// Throwaway probe: show which column of the V Electron cookie DB holds values.
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[process.argv.length - 1]);
const cols = db.prepare('PRAGMA table_info(cookies)').all().map((c) => c.name);
console.log('cols:', cols.join(','));
const rows = db
  .prepare('SELECT host_key, name, length(value) AS vl, length(encrypted_value) AS el, substr(value, 1, 20) AS v FROM cookies LIMIT 6')
  .all();
console.log(JSON.stringify(rows, null, 1));
const auth = db
  .prepare(
    "SELECT host_key, name, length(value) AS vl, length(encrypted_value) AS el FROM cookies WHERE name IN ('SID','SAPISID','LOGIN_INFO','__Secure-1PSID','SSID','HSID')"
  )
  .all();
console.log(JSON.stringify(auth, null, 1));
db.close();