// A small connection log (no names, addresses or content) so drops can be explained.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

module.exports = function log(text) {
  try {
    const f = path.join(app.getPath('userData'), 'connection.log');
    try { if (fs.statSync(f).size > 200000) fs.renameSync(f, f + '.old'); } catch { /* first line */ }
    fs.appendFileSync(f, new Date().toISOString() + ' ' + String(text).replace(/[\r\n]/g, ' ') + '\n');
  } catch { /* logging must never break a session */ }
};
