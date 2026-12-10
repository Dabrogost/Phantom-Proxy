const fs = require('fs');
const path = require('path');

const testDir = __dirname;

const allFiles = fs.readdirSync(testDir)
  .filter(file => file.endsWith('.test.js'))
  .sort();

const filters = process.argv.slice(2).filter(arg => arg !== '--help' && arg !== '-h');

const selected = filters.length === 0
  ? allFiles
  : allFiles.filter(file => filters.some(filter => file === filter || file.includes(filter)));

if (selected.length === 0) {
  console.error(`No test files matched ${filters.join(', ')}.`);
  process.exit(1);
}

for (const file of selected) {
  require(path.join(testDir, file));
}
